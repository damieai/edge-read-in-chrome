// The reading session of one frame. It owns the reading position: it decides where reading
// starts, hands text to the engine chunk by chunk, and turns the engine's timeline back into
// highlights. The engine can be restarted from here at any time (jumping, changing voice,
// recovering after the audio document was closed).
import { t } from '../shared/i18n.js';
import { blockLanguage, detectLanguage, langKey, pickVoice } from '../shared/lang.js';
import { clearPosition, describePosition, loadPosition, matchPosition, savePosition } from '../shared/positions.js';
import { DEFAULT_SETTINGS, loadSettings, MAX_RECENT_VOICES, saveSettings } from '../shared/settings.js';
import { Plan, rangesFor, sentenceRanges, units } from './chunker.js';
import { BlockSource, blockOffsetOf, pickRoot } from './extract.js';
import { Follower, Highlighter, isDarkBackground } from './highlight.js';
import { Outline } from './outline.js';
import { caretAt, caretIsNear } from './point.js';

const send = (msg) => chrome.runtime.sendMessage({ ...msg, to: 'sw' });
const newGen = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
const RESTART_BLOCK_AFTER_MS = 2000; // "previous" restarts the current paragraph once it has been read this long
const RESTART_SENTENCE_AFTER_MS = 1500; // ...and "previous sentence" the current sentence
const SAVE_POSITION_EVERY_MS = 4000;
const OFFER_RESUME_FOR_MS = 15000;
const SETTING_KEYS = ['autoScroll', 'readCode', 'autoLang', 'cleanText', 'hlColor', 'hlMode', 'rememberPosition'];
const SEEK_LEAD = 0.06; // seconds of audio before a word's start that a jump inside the buffer begins at
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
// Speech units (see chunker.js) a voice gets through per second at 1×, until real audio has been measured.
const defaultPace = (lang) => (['zh', 'ja', 'ko'].includes(lang.split('-')[0]) ? 10 : 15);
const incognito = () => !!globalThis.chrome?.extension?.inIncognitoContext;

export class Reader {
  /**
   * @param {{ show(): void, hide(): void, update(patch: object): void, insets(barPos?: object): { top: number, bottom: number } }} ui
   *   the toolbar; `insets` is the room it takes at the top and bottom of the viewport
   */
  constructor(ui) {
    this.ui = ui;
    this.active = false;
    this.gen = '';
    this.state = 'idle';
    this.settings = null;
    this.voices = null;
    this.highlighter = new Highlighter();
    this.follower = new Follower((follow) => this.ui.update({ follow }), () => this.ui.insets(this.settings?.barPos));
    this.raf = 0;
    this.watchdog = 0;
    this.starting = 0;
    this.outline = null; // measures the text, for the progress display
    this.here = null; // the sentence being read: { block, text, offset, end } in block coordinates
    this.pace = 0; // measured speech units per second at 1×
    this.sleep = null; // sleep timer: { kind: 'time', minutes, at } | { kind: 'block', block }
    this.resumeAt = null; // where "play" continues after the sleep timer stopped at a paragraph end
    this.seek = null; // a position saved on an earlier visit, still to be found in the page
    this.savedAt = null; // ...and where it was found
    this.held = false; // the pointer is on the toolbar
    this.endLinger = 8000; // how long the toolbar stays after reading has ended
    this.endTimer = this.noticeTimer = this.saveTimer = 0;
    this.positionDirty = false;
    this.hiddenChecks = 0;
    this.pageRoot = null; // the main content of the page, once it has been looked for
    this.jumps = 0; // counts jumps, so one that is overtaken while it waits for the engine gives way
    this.seekSeq = 0; // counts the jumps made inside the buffered audio, to tell the engine's reports from before one apart
    this.landing = null; // where on the timeline the word begins that the last such jump went to
    this.retrying = false;
    this.onStorage = (changes, area) => this.#settingsChanged(changes, area);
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
    const [settings, saved] = await Promise.all([loadSettings(), mode === 'auto' && !incognito() ? loadPosition(location.href) : null]);
    if (attempt !== this.starting) return;
    this.settings = settings;
    this.pageRoot = null;
    this.follower.enabled = settings.autoScroll;
    this.highlighter.color = settings.hlColor;
    this.highlighter.mode = settings.hlMode;
    const hint = document.documentElement.lang || '';
    this.lang = langKey(hint) || 'en'; // provisional, refined below

    const sel = getSelection();
    const range = sel && !sel.isCollapsed && sel.toString().trim() ? sel.getRangeAt(0).cloneRange() : null;
    let at = null;
    if (mode === 'selection' && range) {
      const source = new BlockSource({ root: document.documentElement, semantic: false, readCode: true, clean: settings.cleanText, limit: range });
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

    // (a plan just to see what would be read; the real one is made once the language is known)
    const sample = at ? new Plan(at.source, at, this.lang).sample(2).trim() : '';
    this.#activate();
    if (!sample) {
      this.state = 'ended';
      this.origin = null;
      this.plan = null;
      const pdf = document.contentType === 'application/pdf' || !!document.querySelector('embed[type="application/pdf"]');
      this.ui.update({ state: 'ended', error: '', progress: null, remaining: null });
      this.#notice(t(pdf ? 'noticePdf' : 'noticeNoText'));
      setTimeout(() => { if (attempt === this.starting && !this.plan) this.stop(); }, pdf ? 6000 : 3500);
      return;
    }
    const lang = await detectLanguage(sample, at.block.el.closest?.('[lang]')?.lang || hint, chrome.i18n?.detectLanguage?.bind(chrome.i18n));
    if (attempt !== this.starting || !this.active) return;
    this.lang = lang;
    this.#loadVoices();
    this.voice = pickVoice(lang, settings.voices, this.voices);
    this.origin = at;
    this.pace = 0;
    this.ui.update({
      rate: settings.rate, volume: settings.volume, voice: this.voice, lang, recentVoices: settings.recentVoices, follow: true,
      sleep: this.#sleepState(), ...Object.fromEntries(SETTING_KEYS.map((key) => [key, settings[key]])),
    });
    this.follower.resume();
    // Reading the page from wherever it happens to start: offer the place it stopped at last time.
    this.seek = mode === 'auto' && !range && settings.rememberPosition ? saved : null;
    this.#launch(this.#plan(at.source, at));
  }

  /** A plan that reads paragraphs in another language with a voice for that language, when that is wanted. */
  #plan(source, at) {
    // A multilingual voice copes with other languages by itself, and keeps the same speaker.
    const switching = this.settings.autoLang && !this.voice.includes('Multilingual');
    return new Plan(source, at, this.lang, switching ? (block, text) => this.#blockLang(block, text) : null);
  }

  #blockLang(block, text) {
    // The page-wide lang attribute already went into this.lang; only a closer one says more.
    const holder = block.el.closest?.('[lang]');
    const local = holder && holder !== document.documentElement && holder !== document.body ? holder.getAttribute('lang') : '';
    return blockLanguage(text, this.lang, local);
  }

  #voiceFor(lang) {
    return !lang || lang === this.lang ? this.voice : pickVoice(lang, this.settings.voices, this.voices);
  }

  #activate() {
    if (!this.active) {
      this.active = true;
      this.follower.attach();
      try { chrome.storage.onChanged.addListener(this.onStorage); } catch { /* extension reloaded */ }
      this.watchdog = setInterval(() => this.#watch(), 2000);
    }
    this.ui.show();
  }

  #loadVoices() {
    if (this.voices) return;
    send({ type: 'voices' }).then((list) => { if (Array.isArray(list) && list.length) this.voices = list; }, () => {});
  }

  #pageSource() {
    // Telling the main content from the rest means measuring the whole page: once per reading is enough.
    if (!this.pageRoot?.isConnected) this.pageRoot = pickRoot(document);
    return new BlockSource({ root: this.pageRoot, semantic: true, readCode: this.settings.readCode, clean: this.settings.cleanText });
  }

  /** Reads anything the user points at, even parts that page-wide reading skips. */
  #openSource() {
    return new BlockSource({ root: document.body ?? document.documentElement, semantic: false, readCode: true, clean: this.settings.cleanText });
  }

  /**
   * The reading position for a DOM position. `exact` starts at that very character, otherwise
   * at the beginning of the sentence around it.
   */
  #locate(node, offset, exact) {
    if (node.nodeType !== 3) return this.#locateElement(node.childNodes?.[offset] ?? node);
    const reaches = (candidate) => (candidate && !candidate.limit && candidate.reaches(node) ? candidate : null);
    // (the text being read is the likeliest place, and staying in it lets a jump reuse audio that is already here)
    const source = reaches(this.plan?.source) ?? reaches(this.#pageSource()) ?? this.#openSource();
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
    // Lines under the toolbar are not what the user is looking at.
    const inset = this.ui.insets(this.settings.barPos);
    for (let y = inset.top + 12; y < window.innerHeight - inset.bottom - 16; y += 14) {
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
    this.jumps++;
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
    this.sentenceSince = Date.now();
    this.shownLang = '';
    this.here = null;
    this.resumeAt = null;
    this.hiddenChecks = 0;
    this.href = location.href;
    this.lastClockAt = Date.now();
    this.seekSeq = 0;
    this.landing = null;
    this.retrying = false;
    this.state = 'buffering';
    this.highlighter.clear();
    clearTimeout(this.endTimer);
    this.ui.update({ state: 'buffering', error: '', errorKind: '', retrying: false });
    this.#notice('');
    // "Until the end of this paragraph" follows a jump to another paragraph.
    if (this.sleep?.kind === 'block') this.sleep.block = plan.chunk(0)?.parts[0].block ?? this.sleep.block;
    if (this.outline?.source !== plan.source) this.#measure(plan.source);
    this.seek = null;
    send({
      type: 'play', gen: this.gen, index: 0, rate: this.settings.rate, volume: this.settings.volume, voice: this.voice,
      sleepAt: this.sleep?.kind === 'time' ? this.sleep.at : 0, title: document.title, site: location.hostname,
    }).then((r) => { if (r?.error) this.#engineFailed(r.error); }, (err) => this.#engineFailed(err?.message));
  }

  #engineFailed(message) {
    if (!chrome.runtime?.id) return this.stop(false); // the extension was reloaded under us
    this.state = 'error';
    this.ui.update({ state: 'error', error: message || '', errorKind: 'engine', retrying: false });
  }

  /** Shows a line of text under the toolbar, optionally with a button ({ label, name }) and for a limited time. */
  #notice(text, action = null, forMs = 0) {
    clearTimeout(this.noticeTimer);
    this.ui.update({ notice: text, noticeAction: action });
    if (text && forMs) this.noticeTimer = setTimeout(() => this.ui.update({ notice: '', noticeAction: null }), forMs);
  }

  // ---- progress, and the position remembered for next time

  /** Starts measuring the text of `source`; on the way, looks for the place reading stopped at last time. */
  #measure(source) {
    this.outline?.cancel();
    this.progressKey = '';
    this.ui.update({ progress: null, remaining: null });
    const seek = this.seek, gen = this.gen;
    let exact = false, loose = null;
    this.outline = new Outline(source, {
      onBlock: seek ? (block, text) => {
        if (exact) return;
        const hit = matchPosition(text, seek);
        if (hit?.exact) {
          exact = true;
          this.#offerResume({ source, block, offset: hit.offset }, seek, gen);
        } else if (hit) {
          loose ??= { source, block, offset: hit.offset };
        }
      } : undefined,
      onDone: () => {
        if (!exact && loose) this.#offerResume(loose, seek, gen);
        this.#showProgress();
      },
    });
  }

  #offerResume(at, saved, gen) {
    // Not when the user has moved on already, or when that is where reading started anyway.
    if (gen !== this.gen || !this.origin) return;
    if (at.block.nodes[0] === this.origin.block.nodes[0] && at.offset === (this.origin.offset ?? 0)) return;
    this.savedAt = at;
    const snippet = saved.sentence.length > 16 ? `${saved.sentence.slice(0, 16)}…` : saved.sentence;
    this.#notice(t('noticeResume', snippet), { label: t('resumeThere'), name: 'resumeSaved' }, OFFER_RESUME_FOR_MS);
  }

  #resumeSaved() {
    const at = this.savedAt;
    this.savedAt = null;
    if (at?.block.nodes[0].isConnected) this.#jump(at);
    else this.#notice('');
  }

  #showProgress() {
    const here = this.here;
    if (!here || !this.plan || this.outline?.source !== this.plan.source) return;
    const at = this.outline.at(here.block, here.text, here.offset);
    if (!at) return;
    const remaining = at.left / ((this.pace || defaultPace(this.lang)) * this.settings.rate);
    // (the toolbar shows whole percents and minutes: skip updates it would not show)
    const key = `${Math.round(at.fraction * 200)}:${Math.round(remaining / 20)}:${this.settings.rate}`;
    if (key === this.progressKey) return;
    this.progressKey = key;
    this.ui.update({ progress: at.fraction, remaining });
  }

  /** Learns how fast the current voice really speaks from a piece of audio that has just been received in full. */
  #calibrate(seg) {
    const last = seg.words?.at(-1), chunk = this.plan.chunk(seg.index);
    if (!last || !chunk || !seg.rate || last[3] < 3) return;
    const pace = units(chunk.text, seg.charOffset ?? 0, last[1]) / (last[3] * seg.rate);
    this.pace = this.pace ? this.pace * 0.6 + pace * 0.4 : pace;
  }

  #savePosition() {
    clearTimeout(this.saveTimer);
    this.saveTimer = 0;
    if (!this.positionDirty || !this.here) return;
    this.positionDirty = false;
    savePosition(this.href, describePosition(this.here.text, this.here.offset, this.here.end));
  }

  /** Messages from the engine. Returns a response, or undefined when the message isn't ours. */
  handle(msg) {
    if (!this.active || !this.plan || msg.gen !== this.gen) return msg.type === 'getChunk' ? { stale: true } : undefined;
    switch (msg.type) {
      case 'getChunk': {
        const chunk = this.plan.chunk(msg.index);
        return chunk ? { text: chunk.text, voice: this.#voiceFor(chunk.lang) } : { done: true };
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
        if (seg) {
          seg.end = msg.end;
          this.#calibrate(seg);
        }
        break;
      }
      case 'tl.trunc':
        for (const g of this.segs) if (g.id > msg.after) this.segById.delete(g.id);
        this.segs = this.segs.filter((g) => g.id <= msg.after);
        break;
      case 'clock': {
        this.lastClockAt = Date.now();
        // A report from before the last jump inside the buffer says where the audio was, not where it is.
        if ((msg.seq ?? 0) < this.seekSeq) return {};
        this.clock = { pos: msg.pos, rate: msg.rate, wall: msg.wall, state: msg.state };
        if (msg.slept && this.sleep?.kind === 'time') {
          this.sleep = null;
          this.ui.update({ sleep: null });
          this.#notice(t('noticeSleepTime'));
          this.#savePosition();
        }
        const retrying = msg.state === 'error' && !!msg.retrying;
        if (msg.state !== this.state || retrying !== this.retrying) {
          const changed = msg.state !== this.state;
          this.state = msg.state;
          this.retrying = retrying;
          this.ui.update({ state: msg.state, error: msg.error ?? '', errorKind: msg.errorKind ?? '', retrying });
          if (changed && msg.state === 'ended') this.#finished();
        }
        break;
      }
      case 'media':
        if (msg.action === 'play' || msg.action === 'pause') this.toggle();
        else if (msg.action === 'nexttrack') this.next();
        else if (msg.action === 'previoustrack') this.prev();
        else if (msg.action === 'seekforward') this.nextSentence();
        else if (msg.action === 'seekbackward') this.prevSentence();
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
    let pos = this.position();
    if (pos === null) return;
    // Right after a jump the audio is in the short lead-in before the word that was jumped to:
    // that word is the one being read, not the end of whatever comes before it.
    if (this.landing !== null) {
      if (pos < this.landing && pos > this.landing - 0.5) pos = this.landing + 0.001;
      else this.landing = null;
    }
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
    const part = partAt(chunk, char);
    if (this.sleep?.kind === 'block' && part.block !== this.sleep.block) return this.#sleepAtBlockEnd(part);
    this.cur = { index: seg.index, char };
    if (this.blockSince?.block !== part.block) this.blockSince = { block: part.block, at: Date.now() };
    // The toolbar shows the voice that is speaking, which changes with the language of the paragraph.
    const lang = chunk.lang || this.lang;
    if (lang !== this.shownLang) {
      this.shownLang = lang;
      this.ui.update({ voice: this.#voiceFor(lang), lang });
    }
    const sentence = chunk.sentences.findLast(([s]) => s <= char) ?? chunk.sentences[0];
    const sentenceKey = `${seg.index}:${sentence?.[0]}`;
    const fresh = sentenceKey !== this.sentenceKey;
    if (fresh) {
      this.sentenceKey = sentenceKey;
      this.sentence = sentence ? rangesFor(chunk, sentence[0], sentence[1]) : [];
      this.dark = isDarkBackground(part.block.el);
      this.sentenceSince = Date.now();
      this.#arrivedAt(part, sentence);
    }
    const wordRanges = word ? rangesFor(chunk, word[0], word[1]) : [];
    this.highlighter.set(this.sentence, wordRanges, this.dark);
    if (fresh) this.follower.reveal(this.sentence[0]);
    else if (wordRanges[0]) this.follower.reveal(wordRanges[0], { strict: true });
  }

  /** A new sentence has started: note where that is, for the progress display and for next time. */
  #arrivedAt(part, sentence) {
    const bt = this.plan.source.text(part.block);
    if (!bt) return;
    const from = Math.max(part.start, sentence?.[0] ?? part.start), to = Math.min(part.end, sentence?.[1] ?? part.end);
    const offset = part.blockStart + (from - part.start);
    this.here = { block: part.block, text: bt.text, offset, end: offset + Math.max(0, to - from) };
    this.#showProgress();
    // Only whole-page reading is remembered, not a selection that was read once.
    if (this.plan.source.limit || incognito() || !this.settings.rememberPosition) return;
    this.positionDirty = true;
    this.saveTimer ||= setTimeout(() => this.#savePosition(), SAVE_POSITION_EVERY_MS);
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
      case 'prevSentence': return this.prevSentence();
      case 'nextSentence': return this.nextSentence();
      case 'rate': return this.setRate(payload.rate, payload.final);
      case 'volume': return this.setVolume(payload.volume, payload.final);
      case 'voice': return this.setVoice(payload.id);
      case 'setting': return this.setSetting(payload.key, payload.value);
      case 'sleep': return this.setSleep(payload.kind, payload.minutes);
      case 'locate': return this.locate();
      case 'retry': return this.#replan();
      case 'resumeSaved': return this.#resumeSaved();
      case 'hold':
        this.held = !!payload.on;
        return this.#lingerThenClose();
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
    this.#savePosition();
    await this.#ctl('pause'); // if the engine is gone, resume() will start it again
  }

  async resume() {
    if (!this.active) return;
    if (!this.plan || this.state === 'ended') return this.#restart();
    if (this.resumeAt?.block.nodes[0].isConnected) return this.#jump(this.resumeAt);
    if (this.#checkGone()) return;
    this.#notice('');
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

  nextSentence() {
    const at = this.#sentenceTarget(1);
    if (at) this.#jump(at);
  }

  /** Back to the start of this sentence, or to the one before when this one has only just begun. */
  prevSentence() {
    const at = this.#sentenceTarget(-1);
    if (at) this.#jump(at);
  }

  #sentenceTarget(dir) {
    const here = this.#here();
    if (!here) return null;
    const { part, chunk } = here, source = this.plan.source, block = part.block;
    const bt = source.text(block);
    if (!bt) return null;
    const sentences = sentenceRanges(bt.text, chunk.lang || this.lang);
    const offset = part.blockStart + Math.max(0, this.cur.char - part.start);
    const i = Math.max(0, sentences.findLastIndex(([s]) => s <= offset));
    if (dir > 0) {
      if (i + 1 < sentences.length) return { source, block, offset: sentences[i + 1][0] };
      const next = source.next(block);
      return next && { source, block: next, offset: 0 }; // null: already in the last sentence
    }
    if (Date.now() - this.sentenceSince > RESTART_SENTENCE_AFTER_MS) return { source, block, offset: sentences[i]?.[0] ?? 0 };
    if (i > 0) return { source, block, offset: sentences[i - 1][0] };
    const prev = source.prev(block);
    const pt = prev && source.text(prev);
    if (!pt) return { source, block, offset: 0 };
    return { source, block: prev, offset: sentenceRanges(pt.text, this.plan.langOf?.(prev, pt.text) || this.lang).at(-1)?.[0] ?? 0 };
  }

  /** Alt+click: continue from the sentence under the pointer. */
  jumpTo(node, offset) {
    const at = this.#locate(node, offset, false);
    if (at) this.#jump(at);
  }

  /**
   * Continues reading from another place. When the audio for that place is still in the
   * engine's buffer (the sentences around the one being read usually are), playback simply moves
   * there, at once; otherwise the engine starts over from there, which takes a new request.
   */
  async #jump(at) {
    this.follower.resume();
    const hit = this.#findBuffered(at);
    if (!hit) return this.#launch(this.#plan(at.source, at));
    const jump = ++this.jumps, gen = this.gen, seq = ++this.seekSeq;
    // The page moves on at once (a second jump right after this one starts from the new place)…
    this.#follow(hit);
    const sought = await send({ type: 'ctl', gen, action: 'seek', pos: hit.pos, seq }).then((r) => r?.sought === true, () => false);
    // …and only if the engine no longer has that audio after all is it asked to start over.
    if (sought || jump !== this.jumps || gen !== this.gen || !this.active) return;
    this.#launch(this.#plan(at.source, at));
  }

  /** Where on the audio timeline the text at `at` is, if the current session has already received it. */
  #findBuffered(at) {
    if (!this.plan || at.source !== this.plan.source || !['playing', 'buffering', 'paused'].includes(this.state)) return null;
    const first = at.block.nodes[0], offset = at.offset ?? 0;
    let hit = null;
    for (const seg of this.segs) {
      if (seg.base == null || !seg.words.length) continue;
      const chunk = this.plan.chunk(seg.index);
      const part = chunk?.parts.find((p) => p.block.nodes[0] === first && p.blockStart <= offset && offset < p.blockStart + (p.end - p.start));
      if (!part) continue;
      const char = part.start + (offset - part.blockStart);
      if ((seg.charOffset ?? 0) > char) continue;
      const i = seg.words.findIndex((w) => w[1] > char);
      // (no word there: its audio has not arrived yet, or the service timed no word near that spot)
      if (i === -1 || seg.words[i][0] - char > 12) continue;
      const word = seg.words[i], before = seg.words[i - 1];
      // (playback starts a moment before the word, so its onset is not clipped: `pos`; the word itself begins at `at`)
      hit = { seg, part, char, at: seg.base + word[2], pos: seg.base + Math.min(word[2], Math.max(before ? before[3] : 0, word[2] - SEEK_LEAD)) };
    }
    return hit;
  }

  /** Playback is being moved to `hit`: follow the audio from there. */
  #follow(hit) {
    this.cur = { index: hit.seg.index, char: hit.char };
    // (stands still at the new place until the engine reports from there)
    this.clock = { pos: hit.pos, rate: this.clock?.rate ?? 1, wall: Date.now(), state: 'buffering' };
    this.landing = hit.at;
    this.shownKey = this.sentenceKey = '';
    this.hint = this.blockSince = this.resumeAt = null;
    this.sentenceSince = Date.now();
    this.hiddenChecks = 0;
    if (this.sleep?.kind === 'block') this.sleep.block = hit.part.block;
    if (this.state === 'paused') {
      this.state = 'buffering';
      this.ui.update({ state: 'buffering' });
    }
    this.#notice('');
    this.#render();
    this.#loop();
  }

  /** Reads again from where this reading began (after it ended). */
  #restart() {
    const origin = this.origin;
    if (origin?.block.nodes[0].isConnected) this.#launch(this.#plan(origin.source, origin));
    else this.start('auto', null); // that text is gone: look at the page afresh
  }

  /** Starts the engine again from the sentence being read (new voice, or the engine went away). */
  #replan() {
    const here = this.#here();
    if (!here) return this.#restart();
    if (this.#checkGone()) return;
    const { chunk, part } = here;
    const sentence = chunk.sentences.findLast(([s]) => s <= this.cur.char);
    const from = sentence && sentence[0] >= part.start ? sentence[0] : part.start;
    this.#launch(this.#plan(this.plan.source, { block: part.block, offset: part.blockStart + (from - part.start) }));
  }

  /**
   * Text options changed (what is skipped, what is tidied up): reads the page again under the
   * new options, continuing from the sentence being read.
   */
  #reread() {
    const old = this.plan?.source, range = this.sentence?.[0];
    if (!old || !range) return;
    const source = new BlockSource({
      root: old.root, semantic: old.semantic, limit: old.limit,
      readCode: old.semantic ? this.settings.readCode : true, clean: this.settings.cleanText,
    });
    const node = range.startContainer;
    const block = node.isConnected && source.reaches(node) ? source.blockAround(node) : null;
    const bt = block && source.text(block);
    if (!bt) return; // can't place the sentence in the new text: carry on with the old one
    const at = blockOffsetOf(bt, node, range.startOffset);
    const sentence = sentenceRanges(bt.text, this.lang).findLast(([s]) => s <= at);
    this.#launch(this.#plan(source, { source, block, offset: sentence ? sentence[0] : 0 }));
  }

  // ---- when reading stops by itself

  /** The end of the text was reached. */
  #finished() {
    this.highlighter.clear();
    const selection = !!this.plan?.source.limit;
    if (!selection) {
      // Nothing left to come back to on this page.
      clearTimeout(this.saveTimer);
      this.saveTimer = 0;
      this.positionDirty = false;
      if (!incognito()) clearPosition(this.href);
    }
    send({ type: 'ended', gen: this.gen }).catch(() => {}); // nothing is playing any more: the badge goes
    this.ui.update({ progress: 1, remaining: null });
    this.#notice(t(selection ? 'noticeSelectionDone' : 'noticeDone'));
    this.#lingerThenClose();
  }

  /** The toolbar of a finished reading goes away after a while, unless the pointer is on it. */
  #lingerThenClose() {
    clearTimeout(this.endTimer);
    if (!this.active || this.state !== 'ended' || this.held) return;
    this.endTimer = setTimeout(() => { if (this.active && this.state === 'ended' && !this.held) this.stop(); }, this.endLinger);
  }

  /** Stops the audio but leaves the toolbar, with a word about why. */
  #halt(text) {
    send({ type: 'stopped', gen: this.gen }).catch(() => {});
    this.state = 'ended';
    this.plan = null;
    this.here = null;
    cancelAnimationFrame(this.raf);
    this.raf = 0;
    this.highlighter.clear();
    this.ui.update({ state: 'ended', progress: null, remaining: null });
    this.#notice(text);
    this.#lingerThenClose();
  }

  /**
   * Single-page sites change their content without loading a new page. When the text being read
   * has been taken out of the page, or is no longer shown, going on reading it makes no sense.
   */
  #checkGone() {
    const block = this.#here()?.part.block;
    if (!block) return false;
    const gone = !block.nodes[0].isConnected;
    // (hidden has to be seen twice in a row: pages do hide things for a moment while they rearrange)
    this.hiddenChecks = !gone && block.el.checkVisibility?.() === false ? this.hiddenChecks + 1 : 0;
    if (!gone && this.hiddenChecks < 2) return false;
    this.#halt(t('noticeChanged'));
    return true;
  }

  #sleepAtBlockEnd(part) {
    this.sleep = null;
    // The first moments of the next paragraph may have been heard already; it starts over on "play".
    this.resumeAt = { source: this.plan.source, block: part.block, offset: part.blockStart };
    this.ui.update({ sleep: null });
    this.pause();
    this.#notice(t('noticeSleepBlock'));
  }

  // ---- settings

  /** @param {boolean} save false when the new value comes from the stored settings themselves */
  async setRate(rate, final = true, save = true) {
    if (!this.active) return;
    this.settings.rate = rate;
    this.ui.update({ rate });
    this.#showProgress();
    if (final && save) saveSettings({ rate });
    const alive = await this.#ctl('rate', { rate, final });
    if (!alive && final && (this.state === 'playing' || this.state === 'buffering')) this.#replan();
  }

  async setVolume(volume, final = true, save = true) {
    if (!this.active) return;
    this.settings.volume = volume;
    this.ui.update({ volume });
    if (final && save) saveSettings({ volume });
    await this.#ctl('volume', { volume }); // an engine that is not running gets it with the next "play"
  }

  /** The voice is chosen for the language being spoken right now, which may not be the page's main one. */
  setVoice(id) {
    if (!this.active || !id) return;
    const lang = this.shownLang || this.lang;
    if (lang === this.lang) this.voice = id;
    this.settings.voices = { ...this.settings.voices, [lang]: id };
    this.settings.recentVoices = [id, ...this.settings.recentVoices.filter((v) => v !== id)].slice(0, MAX_RECENT_VOICES);
    saveSettings({ voices: this.settings.voices, recentVoices: this.settings.recentVoices });
    this.ui.update({ voice: id, recentVoices: this.settings.recentVoices });
    if (this.plan) this.#replan(); // choosing a voice plays it right away
  }

  /** @param {boolean} save false when the new value comes from the stored settings themselves */
  setSetting(key, value, save = true) {
    if (!this.settings || !SETTING_KEYS.includes(key)) return;
    this.settings[key] = value;
    if (save) saveSettings({ [key]: value });
    this.ui.update({ [key]: value });
    if (key === 'autoScroll') {
      this.follower.enabled = value;
    } else if (key === 'hlColor' || key === 'hlMode') {
      this.highlighter.color = this.settings.hlColor;
      this.highlighter.mode = this.settings.hlMode;
      this.shownKey = ''; // paint again
      this.#render();
    } else if (key === 'rememberPosition') {
      if (!value) this.positionDirty = false;
    } else if (this.plan && this.state !== 'ended') {
      if (key === 'autoLang') this.#replan();
      else this.#reread();
    }
  }

  /** The stored settings were changed elsewhere (the options page, another tab): follow them. */
  #settingsChanged(changes, area) {
    const change = area === 'local' && changes.settings;
    if (!change || !this.active || !this.settings) return;
    const before = { ...DEFAULT_SETTINGS, ...change.oldValue }, after = { ...DEFAULT_SETTINGS, ...change.newValue };
    // Only what really changed in storage: a value still being adjusted here (a slider held down) stays.
    const changed = (key) => !same(before[key], after[key]) && !same(this.settings[key], after[key]);
    for (const key of SETTING_KEYS) if (changed(key)) this.setSetting(key, after[key], false);
    if (changed('rate')) this.setRate(after.rate, true, false);
    if (changed('volume')) this.setVolume(after.volume, true, false);
    for (const key of ['voices', 'recentVoices']) if (changed(key)) this.settings[key] = after[key];
    this.ui.update({ recentVoices: this.settings.recentVoices });
  }

  /** @param {'time' | 'block' | ''} kind stop after `minutes`, at the end of this paragraph, or not at all */
  setSleep(kind, minutes = 0) {
    if (!this.active) return;
    const block = this.#here()?.part.block;
    if (kind === 'time' && minutes > 0) this.sleep = { kind, minutes, at: Date.now() + minutes * 60000 };
    else if (kind === 'block' && block) this.sleep = { kind, block };
    else this.sleep = null;
    this.ui.update({ sleep: this.#sleepState() });
    this.#ctl('sleep', { at: this.sleep?.kind === 'time' ? this.sleep.at : 0 });
  }

  /** The sleep timer as the toolbar shows it. */
  #sleepState() {
    const s = this.sleep;
    return !s ? null : s.kind === 'time' ? { kind: 'time', minutes: s.minutes, at: s.at } : { kind: 'block' };
  }

  locate() {
    this.follower.reveal(this.sentence?.[0], { force: true });
  }

  /** @param {boolean} notify tell the service worker (false when it already knows) */
  stop(notify = true) {
    this.starting++;
    if (!this.active) return;
    this.#savePosition();
    this.active = false;
    this.state = 'idle';
    this.plan = null;
    this.here = this.sleep = this.resumeAt = this.seek = this.savedAt = null;
    this.held = false;
    this.outline?.cancel();
    this.outline = null;
    cancelAnimationFrame(this.raf);
    this.raf = 0;
    clearInterval(this.watchdog);
    clearTimeout(this.endTimer);
    clearTimeout(this.noticeTimer);
    try { chrome.storage.onChanged.removeListener(this.onStorage); } catch { /* extension reloaded */ }
    this.pageRoot = null;
    this.follower.detach();
    this.highlighter.dispose();
    this.ui.hide();
    if (notify) send({ type: 'stopped', gen: this.gen }).catch(() => {});
  }

  // The engine reports in every second while it is working. If it goes quiet it was probably
  // closed by the browser; ask, and start it again from where we are.
  async #watch() {
    if (!chrome.runtime?.id) return this.stop(false);
    if (this.plan && this.#checkGone()) return;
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
