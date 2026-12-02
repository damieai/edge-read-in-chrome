// The reading session of one frame. It owns the reading position: it decides where reading
// starts, hands text to the engine chunk by chunk, and turns the engine's timeline back into
// highlights. The engine can be restarted from here at any time (jumping, changing voice,
// recovering after the audio document was closed).
import { detectLanguage, langKey, pickVoice } from '../shared/lang.js';
import { loadSettings, saveSettings } from '../shared/settings.js';
import { Plan, rangesFor, sentenceRanges } from './chunker.js';
import { BlockSource, blockOffsetOf, pickRoot } from './extract.js';
import { Follower, Highlighter, isDarkBackground } from './highlight.js';

const send = (msg) => chrome.runtime.sendMessage({ ...msg, to: 'sw' });
const newGen = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
const RESTART_BLOCK_AFTER_MS = 2000; // "previous" restarts the current paragraph once it has been read this long

/** Text position under a viewport point. */
export function caretAt(x, y) {
  try {
    if (document.caretPositionFromPoint) {
      const p = document.caretPositionFromPoint(x, y);
      return p ? { node: p.offsetNode, offset: p.offset } : null;
    }
    const r = document.caretRangeFromPoint?.(x, y);
    return r ? { node: r.startContainer, offset: r.startOffset } : null;
  } catch {
    return null;
  }
}

/** Whether a caret position really is at height `y` (and not just the nearest text to an empty spot). */
export function caretIsNear(pos, y, tolerance = 28) {
  if (!pos || pos.node.nodeType !== 3) return false;
  try {
    const r = document.createRange();
    r.setStart(pos.node, pos.offset);
    r.collapse(true);
    const rect = r.getClientRects()[0] ?? r.getBoundingClientRect();
    if (!rect || (!rect.height && !rect.top)) return true;
    return y >= rect.top - tolerance && y <= rect.bottom + tolerance;
  } catch {
    return false;
  }
}

export class Reader {
  /** @param {{ show(): void, hide(): void, update(patch: object): void }} ui */
  constructor(ui) {
    this.ui = ui;
    this.active = false;
    this.gen = '';
    this.state = 'idle';
    this.settings = null;
    this.voices = null;
    this.highlighter = new Highlighter();
    this.follower = new Follower((follow) => this.ui.update({ follow }));
    this.raf = 0;
    this.watchdog = 0;
    this.starting = 0;
    this.onVisibility = () => { if (this.active) { this.#render(); this.#loop(); } };
    document.addEventListener('visibilitychange', this.onVisibility);
  }

  /** Stops reading and detaches from the page for good. */
  destroy() {
    this.stop();
    document.removeEventListener('visibilitychange', this.onVisibility);
  }

  // ---- starting

  /**
   * @param {'auto' | 'selection' | 'point'} mode
   * @param {{ node: Node, offset: number, near: boolean, target: Element } | null} point where the context menu was opened
   */
  async start(mode, point) {
    const attempt = ++this.starting;
    const settings = await loadSettings();
    if (attempt !== this.starting) return;
    this.settings = settings;
    this.follower.enabled = settings.autoScroll;
    const hint = document.documentElement.lang || '';
    this.lang = langKey(hint) || 'en'; // provisional, refined below

    const sel = getSelection();
    const range = sel && !sel.isCollapsed && sel.toString().trim() ? sel.getRangeAt(0).cloneRange() : null;
    let at = null;
    if (mode === 'selection' && range) {
      const source = new BlockSource({ root: document.documentElement, semantic: false, readCode: true, limit: range });
      const block = source.first();
      at = block && { source, block, offset: 0 };
    } else if (mode === 'point' && point?.node?.isConnected) {
      at = point.near ? this.#locate(point.node, point.offset, false) : this.#locateElement(point.target ?? point.node);
    } else if (range) {
      at = this.#locate(range.startContainer, range.startOffset, true);
    }
    if (!at) {
      const source = this.#pageSource();
      at = this.#firstVisible(source);
      if (!at) {
        // Nothing in what looks like the main content: read whatever text the page has.
        for (const candidate of [source, this.#openSource()]) {
          const block = candidate.first();
          if (block) { at = { source: candidate, block, offset: 0 }; break; }
        }
      }
    }
    // The native selection would hide our highlight.
    if (range) sel.collapseToStart();

    let plan = at && new Plan(at.source, at, this.lang);
    const sample = plan?.sample(2).trim() ?? '';
    this.#activate();
    if (!sample) {
      this.state = 'ended';
      this.origin = null;
      this.plan = null;
      this.ui.update({ state: 'ended', notice: '没有找到可以朗读的文字', error: '' });
      setTimeout(() => { if (attempt === this.starting && !this.plan) this.stop(); }, 3500);
      return;
    }
    const lang = await detectLanguage(sample, at.block.el.closest?.('[lang]')?.lang || hint, chrome.i18n?.detectLanguage?.bind(chrome.i18n));
    if (attempt !== this.starting || !this.active) return;
    if (lang !== this.lang) {
      this.lang = lang;
      plan = new Plan(at.source, at, lang);
    }
    this.#loadVoices();
    this.voice = pickVoice(lang, settings.voices, this.voices);
    this.origin = at;
    this.ui.update({ rate: settings.rate, voice: this.voice, lang, autoScroll: settings.autoScroll, readCode: settings.readCode, follow: true });
    this.follower.resume();
    this.#launch(plan);
  }

  #activate() {
    if (!this.active) {
      this.active = true;
      this.follower.attach();
      this.watchdog = setInterval(() => this.#watch(), 2000);
    }
    this.ui.show();
  }

  #loadVoices() {
    if (this.voices) return;
    send({ type: 'voices' }).then((list) => { if (Array.isArray(list) && list.length) this.voices = list; }, () => {});
  }

  #pageSource() {
    return new BlockSource({ root: pickRoot(document), semantic: true, readCode: this.settings.readCode });
  }

  /** Reads anything the user points at, even parts that page-wide reading skips. */
  #openSource() {
    return new BlockSource({ root: document.body ?? document.documentElement, semantic: false, readCode: true });
  }

  /**
   * The reading position for a DOM position. `exact` starts at that very character, otherwise
   * at the beginning of the sentence around it.
   */
  #locate(node, offset, exact) {
    if (node.nodeType !== 3) return this.#locateElement(node.childNodes?.[offset] ?? node);
    const candidates = [this.plan?.source, this.#pageSource(), this.#openSource()].filter(Boolean);
    const source = candidates.find((s) => !s.limit && s.reaches(node)) ?? candidates.at(-1);
    const block = source.blockAround(node);
    const bt = block && source.text(block);
    if (!bt) return null;
    let at = blockOffsetOf(bt, node, offset);
    if (!exact) {
      const sentence = sentenceRanges(bt.text, this.lang).findLast(([s]) => s <= at);
      at = sentence ? sentence[0] : 0;
    }
    if (at >= bt.text.length) {
      const next = source.next(block);
      return next && { source, block: next, offset: 0 };
    }
    return { source, block, offset: at };
  }

  /** The first readable block at or inside an element. */
  #locateElement(el) {
    if (!el?.isConnected) return null;
    for (const source of [this.#pageSource(), this.#openSource()]) {
      if (el.nodeType === 1 && !source.reaches(el) && el !== source.root) continue;
      const block = source.blockFrom(el);
      if (block) return { source, block, offset: 0 };
    }
    return null;
  }

  /** The sentence at the top of what is currently on screen, so reading starts where the user is looking. */
  #firstVisible(source) {
    const scroller = document.scrollingElement;
    if ((scroller?.scrollTop ?? 0) < 100) return null; // at the top: start from the beginning
    const rect = source.root.getBoundingClientRect();
    const clampX = (x) => Math.min(window.innerWidth - 4, Math.max(4, x));
    const xs = [0.5, 0.25, 0.75].map((f) => clampX(rect.left + rect.width * f));
    for (let y = 84; y < window.innerHeight - 16; y += 14) {
      for (const x of xs) {
        const pos = caretAt(x, y);
        if (!pos || pos.node.nodeType !== 3 || !/\S/.test(pos.node.data)) continue;
        if (!source.reaches(pos.node) || !caretIsNear(pos, y, 12)) continue;
        const block = source.blockAround(pos.node);
        const bt = block && source.text(block);
        if (!bt) continue;
        const at = blockOffsetOf(bt, pos.node, pos.offset);
        const sentence = sentenceRanges(bt.text, this.lang).findLast(([s]) => s <= at);
        return { source, block, offset: sentence ? sentence[0] : 0 };
      }
    }
    return null;
  }

  // ---- running a plan

  #launch(plan) {
    this.plan = plan;
    this.gen = newGen();
    this.segs = [];
    this.segById = new Map();
    this.clock = null;
    this.cur = { index: 0, char: 0 };
    this.shownKey = '';
    this.sentenceKey = '';
    this.sentence = [];
    this.hint = null;
    this.blockSince = null;
    this.lastClockAt = Date.now();
    this.state = 'buffering';
    this.highlighter.clear();
    this.ui.update({ state: 'buffering', error: '', notice: '' });
    send({ type: 'play', gen: this.gen, index: 0, rate: this.settings.rate, voice: this.voice, title: document.title, site: location.hostname })
      .then((r) => { if (r?.error) this.#engineFailed(r.error); }, (err) => this.#engineFailed(err?.message));
  }

  #engineFailed(message) {
    if (!chrome.runtime?.id) return this.stop(false); // the extension was reloaded under us
    this.state = 'error';
    this.ui.update({ state: 'error', error: message || '' });
  }

  /** Messages from the engine. Returns a response, or undefined when the message isn't ours. */
  handle(msg) {
    if (!this.active || !this.plan || msg.gen !== this.gen) return msg.type === 'getChunk' ? { stale: true } : undefined;
    switch (msg.type) {
      case 'getChunk': {
        const chunk = this.plan.chunk(msg.index);
        return chunk ? { text: chunk.text } : { done: true };
      }
      case 'tl.seg': {
        const seg = this.segById.get(msg.seg.id) ?? { words: [] };
        Object.assign(seg, msg.seg, { end: seg.end ?? null });
        this.segById.set(seg.id, seg);
        this.segs = this.segs.filter((g) => g.id !== seg.id).concat(seg).sort((a, b) => a.base - b.base || a.id - b.id);
        if (this.segs.length > 60) for (const old of this.segs.splice(0, 20)) this.segById.delete(old.id);
        break;
      }
      case 'tl.words': {
        let seg = this.segById.get(msg.id);
        if (!seg) this.segById.set(msg.id, seg = { id: msg.id, words: [] }); // its tl.seg is still on the way
        seg.words.push(...msg.words);
        break;
      }
      case 'tl.segEnd': {
        const seg = this.segById.get(msg.id);
        if (seg) seg.end = msg.end;
        break;
      }
      case 'tl.trunc':
        for (const g of this.segs) if (g.id > msg.after) this.segById.delete(g.id);
        this.segs = this.segs.filter((g) => g.id <= msg.after);
        break;
      case 'clock':
        this.clock = { pos: msg.pos, rate: msg.rate, wall: msg.wall, state: msg.state };
        this.lastClockAt = Date.now();
        if (msg.state !== this.state) {
          this.state = msg.state;
          if (msg.state === 'ended') this.highlighter.clear();
          this.ui.update({ state: msg.state, error: msg.error ?? '' });
        }
        break;
      case 'media':
        if (msg.action === 'play' || msg.action === 'pause') this.toggle();
        else if (msg.action === 'nexttrack') this.next();
        else if (msg.action === 'previoustrack') this.prev();
        else if (msg.action === 'stop') this.stop();
        return {};
      default:
        return undefined;
    }
    this.#render();
    this.#loop();
    return {};
  }

  // ---- timeline -> highlight

  /** Where the audio playhead is right now, estimated from the engine's last report. */
  position() {
    const c = this.clock;
    if (!c) return null;
    if (c.state !== 'playing') return c.pos;
    return c.pos + (Math.min(Date.now() - c.wall, 2500) / 1000) * c.rate;
  }

  #render() {
    if (!this.active || this.state === 'ended') return;
    const pos = this.position();
    if (pos === null) return;
    let seg = null;
    for (const g of this.segs) {
      if (g.base <= pos + 0.005) seg = g; else break;
    }
    if (!seg) return;
    const t = pos - seg.base, words = seg.words;
    let i = this.hint?.seg === seg ? this.hint.i : 0;
    if (i >= words.length || words[i][2] > t) i = 0;
    while (i < words.length && words[i][2] <= t) i++;
    const wi = i - 1;
    this.hint = { seg, i: Math.max(0, wi) };
    const key = `${seg.id}:${wi}`;
    if (key === this.shownKey) return;
    this.shownKey = key;

    const chunk = this.plan.chunk(seg.index);
    if (!chunk) return;
    const word = wi >= 0 ? words[wi] : null;
    const char = word ? word[0] : seg.charOffset;
    this.cur = { index: seg.index, char };
    const part = partAt(chunk, char);
    if (this.blockSince?.block !== part.block) this.blockSince = { block: part.block, at: Date.now() };
    const sentence = chunk.sentences.findLast(([s]) => s <= char) ?? chunk.sentences[0];
    const sentenceKey = `${seg.index}:${sentence?.[0]}`;
    const fresh = sentenceKey !== this.sentenceKey;
    if (fresh) {
      this.sentenceKey = sentenceKey;
      this.sentence = sentence ? rangesFor(chunk, sentence[0], sentence[1]) : [];
      this.dark = isDarkBackground(part.block.el);
    }
    const wordRanges = word ? rangesFor(chunk, word[0], word[1]) : [];
    this.highlighter.set(this.sentence, wordRanges, this.dark);
    if (fresh) this.follower.reveal(this.sentence[0]);
    else if (wordRanges[0]) this.follower.reveal(wordRanges[0], { strict: true });
  }

  #loop() {
    if (this.raf || !this.active || this.state !== 'playing' || document.visibilityState !== 'visible') return;
    this.raf = requestAnimationFrame(() => {
      this.raf = 0;
      this.#render();
      this.#loop();
    });
  }

  // ---- controls

  async #ctl(action, extra) {
    try {
      return (await send({ type: 'ctl', gen: this.gen, action, ...extra }))?.alive === true;
    } catch {
      return false;
    }
  }

  action(name, payload = {}) {
    switch (name) {
      case 'toggle': return this.toggle();
      case 'prev': return this.prev();
      case 'next': return this.next();
      case 'rate': return this.setRate(payload.rate, payload.final);
      case 'voice': return this.setVoice(payload.id);
      case 'setting': return this.setSetting(payload.key, payload.value);
      case 'locate': return this.locate();
      case 'retry': return this.#replan();
      case 'close': return this.stop();
      default: return undefined;
    }
  }

  toggle() {
    if (!this.active) return;
    if (this.state === 'playing' || this.state === 'buffering') this.pause();
    else if (this.state === 'error') this.#replan();
    else this.resume();
  }

  async pause() {
    if (!this.active || !this.plan) return;
    this.state = 'paused';
    this.ui.update({ state: 'paused' });
    await this.#ctl('pause'); // if the engine is gone, resume() will start it again
  }

  async resume() {
    if (!this.active) return;
    if (!this.plan || this.state === 'ended') {
      if (this.origin) this.#launch(new Plan(this.origin.source, this.origin, this.lang));
      return;
    }
    this.state = 'buffering';
    this.ui.update({ state: 'buffering' });
    if (!(await this.#ctl('resume'))) this.#replan();
  }

  #here() {
    const chunk = this.plan?.chunk(this.cur.index);
    return chunk ? { chunk, part: partAt(chunk, this.cur.char) } : null;
  }

  next() {
    const here = this.#here();
    if (!here) return;
    const block = here.part.block;
    let target = here.chunk.parts.find((p) => p.start > here.part.start && p.block !== block);
    for (let i = this.cur.index + 1; !target; i++) {
      const chunk = this.plan.chunk(i);
      if (!chunk) return; // already in the last paragraph
      target = chunk.parts.find((p) => p.block !== block);
    }
    this.#jump({ source: this.plan.source, block: target.block, offset: target.blockStart });
  }

  prev() {
    const here = this.#here();
    if (!here) return;
    const block = here.part.block, source = this.plan.source;
    const readFor = this.blockSince?.block === block ? Date.now() - this.blockSince.at : Infinity;
    const target = readFor > RESTART_BLOCK_AFTER_MS ? block : source.prev(block) ?? block;
    this.#jump({ source, block: target, offset: 0 });
  }

  /** Alt+click: continue from the sentence under the pointer. */
  jumpTo(node, offset) {
    const at = this.#locate(node, offset, false);
    if (at) this.#jump(at);
  }

  #jump(at) {
    this.follower.resume();
    this.#launch(new Plan(at.source, at, this.lang));
  }

  /** Starts the engine again from the sentence being read (new voice, or the engine went away). */
  #replan() {
    const here = this.#here();
    if (!here) {
      if (this.origin) this.#launch(new Plan(this.origin.source, this.origin, this.lang));
      return;
    }
    const { chunk, part } = here;
    if (!part.block.nodes[0].isConnected) {
      // The page replaced the text we were reading.
      this.state = 'ended';
      this.highlighter.clear();
      this.ui.update({ state: 'ended', notice: '页面内容已变化，朗读已停止' });
      return;
    }
    const sentence = chunk.sentences.findLast(([s]) => s <= this.cur.char);
    const from = sentence && sentence[0] >= part.start ? sentence[0] : part.start;
    this.#launch(new Plan(this.plan.source, { block: part.block, offset: part.blockStart + (from - part.start) }, this.lang));
  }

  async setRate(rate, final = true) {
    if (!this.active) return;
    this.settings.rate = rate;
    this.ui.update({ rate });
    if (final) saveSettings({ rate });
    const alive = await this.#ctl('rate', { rate, final });
    if (!alive && final && (this.state === 'playing' || this.state === 'buffering')) this.#replan();
  }

  setVoice(id) {
    if (!this.active || !id) return;
    this.voice = id;
    this.settings.voices = { ...this.settings.voices, [this.lang]: id };
    saveSettings({ voices: this.settings.voices });
    this.ui.update({ voice: id });
    if (this.plan) this.#replan(); // choosing a voice plays it right away
  }

  setSetting(key, value) {
    if (!this.settings || !['autoScroll', 'readCode'].includes(key)) return;
    this.settings[key] = value;
    saveSettings({ [key]: value });
    if (key === 'autoScroll') this.follower.enabled = value;
  }

  locate() {
    this.follower.reveal(this.sentence?.[0], { force: true });
  }

  /** @param {boolean} notify tell the service worker (false when it already knows) */
  stop(notify = true) {
    this.starting++;
    if (!this.active) return;
    this.active = false;
    this.state = 'idle';
    this.plan = null;
    cancelAnimationFrame(this.raf);
    this.raf = 0;
    clearInterval(this.watchdog);
    this.follower.detach();
    this.highlighter.dispose();
    this.ui.hide();
    if (notify) send({ type: 'stopped', gen: this.gen }).catch(() => {});
  }

  // The engine reports in every second while it is working. If it goes quiet it was probably
  // closed by the browser; ask, and start it again from where we are.
  async #watch() {
    if (!chrome.runtime?.id) return this.stop(false);
    if (!this.plan || (this.state !== 'playing' && this.state !== 'buffering')) return;
    if (Date.now() - this.lastClockAt < 5000) return;
    this.lastClockAt = Date.now();
    const gen = this.gen;
    if (!(await this.#ctl('ping')) && this.active && gen === this.gen) this.#replan();
  }
}

function partAt(chunk, char) {
  return chunk.parts.findLast((p) => p.start <= char) ?? chunk.parts[0];
}
