// The floating toolbar. It lives in a closed shadow root so page styles can't reach it, and it
// only reports what the user did (`onAction`) — the reader decides what that means.
import { BAR_HOST_ID, MAX_RATE, MIN_RATE } from '../../shared/constants.js';
import { t, uiLocale } from '../../shared/i18n.js';
import { HIGHLIGHT_COLORS, loadSettings, saveSettings } from '../../shared/settings.js';
import { STYLES } from './styles.js';

const ICONS = {
  prev: 'M6 6h2v12H6zm3.5 6 8.5 6V6z',
  next: 'M16 6h2v12h-2zM6 18l8.5-6L6 6z',
  back: 'M11 18V6l-8.5 6 8.5 6zm.5-6 8.5 6V6l-8.5 6z',
  fwd: 'M4 18l8.5-6L4 6v12zm9-12v12l8.5-6L13 6z',
  play: 'M8 5v14l11-7z',
  pause: 'M6 5h4v14H6zm8 0h4v14h-4z',
  close: 'M19 6.41 17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z',
  more: 'M6 10a2 2 0 1 0 0 4 2 2 0 0 0 0-4zm12 0a2 2 0 1 0 0 4 2 2 0 0 0 0-4zm-6 0a2 2 0 1 0 0 4 2 2 0 0 0 0-4z',
  locate: 'M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8zm8.94 3A8.99 8.99 0 0 0 13 3.06V1h-2v2.06A8.99 8.99 0 0 0 3.06 11H1v2h2.06A8.99 8.99 0 0 0 11 20.94V23h2v-2.06A8.99 8.99 0 0 0 20.94 13H23v-2h-2.06zM12 19a7 7 0 1 1 0-14 7 7 0 0 1 0 14z',
  caret: 'M7 10l5 5 5-5z',
  grip: 'M9 5a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3zm6 0a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3zM9 10.5a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3zm6 0a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3zM9 16a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3zm6 0a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3z',
  check: 'M9 16.2 4.8 12l-1.4 1.4L9 19 21 7l-1.4-1.4z',
};
const PRESETS = [0.75, 1, 1.25, 1.5, 2, 2.5, 3];
// [value, message key, value for the message]
const SLEEP_CHOICES = [['', 'off'], ['block', 'sleepBlock'], ['15', 'sleepMinutes', 15], ['30', 'sleepMinutes', 30], ['60', 'sleepMinutes', 60]];
const COLOR_KEYS = { yellow: 'colorYellow', green: 'colorGreen', blue: 'colorBlue', pink: 'colorPink' };
const MODE_CHOICES = [['both', 'modeBoth'], ['sentence', 'modeSentence'], ['word', 'modeWord'], ['off', 'off']];
const BAR_HEIGHT = 46; // of the toolbar itself, for when it is not on screen to be measured
// Friendlier names for the Chinese voices in a Chinese interface; otherwise the name from the voice's id.
const ZH_NAMES = {
  Xiaoxiao: '晓晓', Xiaoyi: '晓伊', Yunjian: '云健', Yunxi: '云希', Yunxia: '云夏', Yunyang: '云扬',
  'liaoning-Xiaobei': '晓北（东北话）', 'shaanxi-Xiaoni': '晓妮（陕西话）',
  HiuGaai: '曉佳', HiuMaan: '曉曼', WanLung: '雲龍', HsiaoChen: '曉臻', YunJhe: '雲哲', HsiaoYu: '曉雨',
};

function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (v === true) el.setAttribute(k, '');
    else if (v !== false && v != null) el.setAttribute(k, v);
  }
  for (const c of children) if (c != null) el.append(c);
  return el;
}

function icon(name) {
  const NS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(NS, 'path');
  path.setAttribute('d', ICONS[name]);
  svg.append(path);
  return svg;
}

function formatRate(rate) {
  const hundredths = Math.round(rate * 100);
  return `${(hundredths / 100).toFixed(hundredths % 10 ? 2 : 1)}×`;
}

/** "12 分钟", "1 小时 5 分": a length of time in round figures. */
function formatDuration(seconds) {
  if (seconds < 50) return t('durUnderMinute');
  const minutes = Math.max(1, Math.round(seconds / 60));
  if (minutes < 60) return t('durMinutes', minutes);
  return minutes % 60 ? t('durHoursMinutes', Math.floor(minutes / 60), minutes % 60) : t('durHours', Math.floor(minutes / 60));
}

/** "剩 12 分钟" */
export function formatLeft(seconds) {
  return t('timeLeft', formatDuration(seconds));
}

/**
 * What went wrong, in words that say what to do about it.
 * @param {string} kind a TtsError kind
 * @param {string} raw the engine's own message, for errors of no known kind
 * @param {boolean} retrying the engine keeps trying by itself
 */
export function errorText(kind, raw, online = globalThis.navigator?.onLine !== false, retrying = false) {
  if (!online) return t(retrying ? 'errOfflineRetrying' : 'errOffline');
  const again = (text) => (retrying ? t('errRetrying', text) : text);
  switch (kind) {
    case 'handshake':
    case 'timeout':
      return again(t('errConnect'));
    case 'no-audio': return retrying ? again(t('errNoAudioRetrying')) : t('errNoAudio');
    case 'incomplete': return retrying ? again(t('errIncompleteRetrying')) : t('errIncomplete');
    case 'engine': return t('errEngine');
    default: return again(raw || t('errUnknown'));
  }
}

/**
 * How much of the top and bottom of the viewport the toolbar takes, so the text being read is
 * kept clear of it. `top`/`bottom` are the toolbar's edges in the viewport.
 */
export function barInsets(top, bottom, viewportHeight) {
  const cap = viewportHeight * 0.35; // a toolbar left in the middle of the page is not avoided
  return (top + bottom) / 2 < viewportHeight / 2
    ? { top: Math.min(cap, bottom + 14), bottom: 0 }
    : { top: 24, bottom: Math.min(cap, viewportHeight - top + 14) };
}

/** The same for a toolbar that is not on screen yet, from its remembered position. */
export function expectedInsets(barPos, viewportHeight) {
  const top = Math.min(Math.max(8, viewportHeight - BAR_HEIGHT - 8), Math.max(8, barPos?.top ?? 12));
  return barInsets(top, top + BAR_HEIGHT, viewportHeight);
}

/** A shortcut as Chrome names it ("Ctrl+Shift+U", "⇧⌘U") as a row of keys. */
// (Chrome spells out some keys, in the language of its interface)
const KEY_NAMES = { Comma: ',', Period: '.', 逗号: ',', 句号: '.', Left: '←', Right: '→', Up: '↑', Down: '↓' };
export function keys(shortcut) {
  if (!shortcut) return [h('span', { class: 'unset' }, t('unset'))];
  return shortcut.split('+').flatMap((key, i) => [i ? ' + ' : null, h('kbd', {}, key === 'Space' ? t('keySpace') : KEY_NAMES[key] ?? key)]);
}

export function voiceName(id) {
  const short = id.split('-').slice(2).join('-').replace(/Neural$/, '');
  return (uiLocale() === 'zh' && ZH_NAMES[short]) || short.replace(/Multilingual$/, '').replace(/([a-z])([A-Z])/g, '$1 $2');
}

let languageNames;
function localeLabel(locale) {
  try {
    languageNames ??= new Intl.DisplayNames([uiLocale() === 'zh' ? 'zh-CN' : 'en'], { type: 'language' });
    return languageNames.of(locale.split('-').slice(0, 2).join('-')) ?? locale;
  } catch {
    return locale;
  }
}

export class Bar {
  /** @param {(action: string, payload?: object) => void} onAction */
  constructor(onAction) {
    this.onAction = onAction;
    this.state = {
      state: 'buffering', rate: 1, volume: 1, voice: '', lang: '', follow: true,
      error: '', errorKind: '', retrying: false, // the engine keeps trying by itself after the error
      notice: '', noticeAction: null, // { label, name }: a button next to the notice
      progress: null, remaining: null, // share of the text that has been read; seconds left
      sleep: null, // { kind: 'block' } | { kind: 'time', minutes, at }
      recentVoices: [],
      autoScroll: true, readCode: false, autoLang: true, cleanText: true, hlColor: 'yellow', hlMode: 'both',
    };
    this.host = null;
    this.open = null; // name of the open panel
    this.voices = null;
    this.query = '';
    this.pos = { cx: 0.5, top: 12 };
    this.shortcuts = null;
    this.hovered = false;
    this.held = false;
    this.root = null;
    this.onDocPointer = (ev) => { if (this.open && !ev.composedPath().includes(this.host)) this.#toggle(null); };
    this.onResize = () => this.#place();
  }

  get visible() {
    return !!this.host;
  }

  show() {
    if (this.host) return;
    const host = h('div', { id: BAR_HOST_ID });
    this.host = host;
    const root = host.attachShadow({ mode: 'closed' });
    this.root = root;
    root.append(h('style', {}, STYLES), this.#build());
    // Keys typed into the toolbar must not trigger the page's own shortcuts.
    for (const type of ['keydown', 'keyup', 'keypress']) {
      host.addEventListener(type, (ev) => {
        if (type === 'keydown') this.#onKey(ev);
        ev.stopPropagation();
      });
    }
    // While the pointer is on the toolbar (or a panel is open) it should not go away by itself.
    host.addEventListener('pointerenter', () => { this.hovered = true; this.#reportHold(); });
    host.addEventListener('pointerleave', () => { this.hovered = false; this.#reportHold(); });
    document.documentElement.append(host);
    try {
      // The top layer keeps the toolbar above modal dialogs and fullscreen elements.
      host.popover = 'manual';
      host.showPopover();
    } catch { /* older browser: the z-index has to do */ }
    document.addEventListener('pointerdown', this.onDocPointer, true);
    window.addEventListener('resize', this.onResize);
    loadSettings().then((s) => { if (s.barPos) { this.pos = s.barPos; this.#place(); } });
    this.#place();
    this.#render();
  }

  hide() {
    if (!this.host) return;
    document.removeEventListener('pointerdown', this.onDocPointer, true);
    window.removeEventListener('resize', this.onResize);
    this.host.remove();
    this.host = this.root = null;
    this.open = null;
    this.hovered = this.held = false;
  }

  #reportHold() {
    const held = this.hovered || !!this.open;
    if (held === this.held) return;
    this.held = held;
    this.onAction('hold', { on: held });
  }

  /** Room the toolbar takes at the top and bottom of the viewport. */
  insets() {
    if (!this.host) return expectedInsets(this.pos, window.innerHeight);
    const r = this.el.bar.getBoundingClientRect();
    return barInsets(r.top, r.bottom, window.innerHeight);
  }

  update(patch) {
    Object.assign(this.state, patch);
    if (this.host) this.#render();
  }

  // ---- structure

  #build() {
    const act = (name, payload) => () => this.onAction(name, payload);
    const button = (name, title, onclick, ...children) => h('button', { class: `btn ${name}`, type: 'button', title, 'aria-label': title, onclick }, ...children);

    this.el = {};
    const e = this.el;
    e.prev = button('prev', t('prevParagraph'), act('prev'), icon('prev'));
    e.back = button('back', t('prevSentence'), act('prevSentence'), icon('back'));
    e.fwd = button('fwd', t('nextSentence'), act('nextSentence'), icon('fwd'));
    e.playIcon = icon('play');
    e.pauseIcon = icon('pause');
    e.spinner = h('span', { class: 'spinner' });
    e.play = button('play', t('play'), act('toggle'), e.playIcon, e.pauseIcon, e.spinner);
    e.next = button('next', t('nextParagraph'), act('next'), icon('next'));
    e.rateLabel = h('span', {}, '1.0×');
    e.rate = button('text rate', t('speed'), () => this.#toggle('rate'), e.rateLabel);
    e.voiceLabel = h('span', { class: 'ellipsis' }, t('voice'));
    e.voice = button('text voice', t('chooseVoice'), () => this.#toggle('voice'), e.voiceLabel, icon('caret'));
    e.more = button('more', t('more'), () => this.#toggle('more'), icon('more'));
    e.locate = button('locate', t('locate'), act('locate'), icon('locate'));
    e.close = button('close', t('close'), act('close'), icon('close'));
    e.noteText = h('span', {});
    // The button next to a notice: "retry" for an error, otherwise whatever the notice offers.
    e.retry = h('button', {
      class: 'link', type: 'button',
      onclick: () => {
        const name = this.state.state === 'error' ? 'retry' : this.state.noticeAction?.name;
        if (name) this.onAction(name);
      },
    }, t('retry'));
    e.note = h('div', { class: 'note', role: 'status' }, e.noteText, e.retry);
    e.panel = h('div', { class: 'panel', hidden: true });
    e.grip = h('span', { class: 'grip', title: t('dragBar') }, icon('grip'));
    e.time = h('span', { class: 'time' });
    e.fill = h('span', { class: 'fill' });
    e.progress = h('span', { class: 'progress', role: 'progressbar', 'aria-label': t('progress'), 'aria-valuemin': 0, 'aria-valuemax': 100 }, e.fill);
    e.bar = h('div', { class: 'bar', role: 'toolbar', 'aria-label': t('toolbar') },
      e.grip, e.prev, e.back, e.play, e.fwd, e.next, h('span', { class: 'sep' }), e.rate, e.voice, e.time, e.more, e.locate, h('span', { class: 'sep' }), e.close, e.progress);
    this.#makeDraggable(e.bar);
    e.wrap = h('div', { class: 'wrap' }, e.bar, e.note, e.panel);
    return e.wrap;
  }

  #render() {
    const s = this.state, e = this.el;
    const busy = s.state === 'buffering';
    const running = s.state === 'playing' || busy;
    e.play.dataset.mode = busy ? 'busy' : running ? 'pause' : 'play';
    e.play.title = t(running ? 'pause' : s.state === 'ended' ? 'readAgain' : 'play');
    e.play.setAttribute('aria-label', e.play.title);
    e.rateLabel.textContent = formatRate(s.rate);
    e.voiceLabel.textContent = s.voice ? voiceName(s.voice) : t('voice');
    e.locate.hidden = s.follow;

    const percent = s.progress == null ? null : Math.round(s.progress * 100);
    e.progress.hidden = percent === null;
    e.fill.style.width = `${percent ?? 0}%`;
    e.progress.setAttribute('aria-valuenow', String(percent ?? 0));
    const showTime = s.remaining != null && s.state !== 'ended';
    e.time.hidden = !showTime;
    if (showTime) {
      e.time.textContent = formatLeft(s.remaining);
      e.time.title = t('timeTitle', percent ?? 0, formatDuration(s.remaining));
    }

    const failed = s.state === 'error';
    const message = failed ? t('errPrefix', errorText(s.errorKind, s.error, undefined, s.retrying)) : s.notice;
    e.note.hidden = !message;
    e.note.dataset.kind = failed ? 'error' : 'info';
    e.noteText.textContent = message || '';
    e.retry.hidden = !failed && !(message && s.noticeAction);
    e.retry.textContent = failed ? t('retry') : s.noticeAction?.label ?? '';

    e.more.dataset.dot = s.sleep ? '1' : '';
    e.more.title = s.sleep ? t('moreWith', this.#sleepText()) : t('more');
    for (const name of ['rate', 'voice', 'more']) e[name].setAttribute('aria-expanded', String(this.open === name));
    if (this.open === 'rate') this.#syncRatePanel();
    if (this.open === 'voice') this.#markCurrentVoice();
    if (this.open === 'more') this.#syncMorePanel();
  }

  // ---- keyboard

  #onKey(ev) {
    const active = this.root?.activeElement;
    if (ev.key === 'Escape' && this.open) {
      // Closing a panel from the keyboard leaves the focus on the button that opened it.
      const opener = this.el[this.open];
      this.#toggle(null);
      opener?.focus();
      return;
    }
    const step = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -1, ArrowDown: 1, Home: -Infinity, End: Infinity }[ev.key];
    if (step === undefined || ev.altKey || ev.ctrlKey || ev.metaKey || !active) return;
    const move = (items, from) => {
      if (!items.length) return;
      const to = Math.min(items.length - 1, Math.max(0, step === -Infinity ? 0 : step === Infinity ? items.length - 1 : from + step));
      items[to].focus();
      ev.preventDefault();
    };
    if (this.open === 'voice' && this.el.panel.contains(active)) {
      // The list of voices: arrows walk through it, and lead from the search box into it and back.
      const vertical = ev.key === 'ArrowUp' || ev.key === 'ArrowDown';
      const items = [...this.voiceList.querySelectorAll('.item')];
      const at = items.indexOf(active);
      if (at === -1) {
        if (ev.key === 'ArrowDown') move([this.voiceList.querySelector('.item.on') ?? items[0]].filter(Boolean), -1);
      } else if (ev.key === 'ArrowUp' && at === 0) {
        this.el.panel.querySelector('.search')?.focus();
        ev.preventDefault();
      } else if (vertical || ev.key === 'Home' || ev.key === 'End') {
        move(items, at);
      }
    } else if (active.matches('.bar > button') && ev.key !== 'ArrowUp' && ev.key !== 'ArrowDown') {
      // The toolbar itself: left and right go from button to button.
      const buttons = [...this.el.bar.querySelectorAll(':scope > button:not([hidden])')];
      move(buttons, buttons.indexOf(active));
    }
  }

  // ---- panels

  #toggle(name) {
    const byKeyboard = !!name && !!this.el[name]?.matches(':focus-visible');
    this.open = this.open === name ? null : name;
    const panel = this.el.panel;
    panel.replaceChildren();
    panel.hidden = !this.open;
    panel.dataset.kind = this.open ?? '';
    if (this.open === 'rate') this.#buildRatePanel(panel);
    else if (this.open === 'voice') this.#buildVoicePanel(panel);
    else if (this.open === 'more') this.#buildMorePanel(panel);
    // Opened from the keyboard, a panel takes the focus (the voice panel always does: its search box).
    if (byKeyboard && (this.open === 'rate' || this.open === 'more')) panel.querySelector('input')?.focus();
    this.#render();
    this.#reportHold();
  }

  #buildRatePanel(panel) {
    const setRate = (rate, final) => {
      rate = Math.min(MAX_RATE, Math.max(MIN_RATE, Math.round(rate * 100) / 100));
      this.state.rate = rate;
      this.onAction('rate', { rate, final });
      this.#render();
    };
    this.rateValue = h('button', { class: 'big', type: 'button', title: t('resetSpeed'), onclick: () => setRate(1, true) }, '');
    this.rateSlider = h('input', {
      type: 'range', min: MIN_RATE, max: MAX_RATE, step: 0.1, 'aria-label': t('speed'),
      oninput: (ev) => setRate(Number(ev.target.value), false),
      onchange: (ev) => setRate(Number(ev.target.value), true),
    });
    this.rateChips = PRESETS.map((r) => h('button', { class: 'chip', type: 'button', 'data-rate': r, onclick: () => setRate(r, true) }, formatRate(r)));
    panel.append(this.rateValue, this.rateSlider, h('div', { class: 'scale' }, h('span', {}, t('slow')), h('span', {}, t('fast'))), h('div', { class: 'chips' }, ...this.rateChips));
    this.#syncRatePanel();
  }

  #syncRatePanel() {
    const { rate } = this.state;
    this.rateValue.textContent = formatRate(rate);
    if (this.rateSlider.matches(':active') === false) this.rateSlider.value = String(rate);
    for (const chip of this.rateChips) chip.classList.toggle('on', Math.abs(Number(chip.dataset.rate) - rate) < 0.001);
  }

  async #buildVoicePanel(panel) {
    const search = h('input', {
      type: 'search', class: 'search', placeholder: t('searchVoices'), 'aria-label': t('searchVoicesLabel'),
      oninput: (ev) => { this.query = ev.target.value; this.#fillVoices(); },
    });
    search.value = this.query;
    this.voiceList = h('div', { class: 'list', role: 'listbox', 'aria-label': t('voice') }, h('div', { class: 'empty' }, t('loadingVoices')));
    panel.append(search, this.voiceList);
    if (!this.voices?.length) {
      try { this.voices = await chrome.runtime.sendMessage({ to: 'sw', type: 'voices' }); } catch { this.voices = []; }
    }
    if (this.open !== 'voice') return;
    this.#fillVoices();
    search.focus();
  }

  #fillVoices() {
    const list = this.voiceList;
    if (!Array.isArray(this.voices) || !this.voices.length) {
      list.replaceChildren(h('div', { class: 'empty' }, t('voicesFailed')));
      return;
    }
    const q = this.query.trim().toLowerCase();
    const base = (this.state.lang || '').split('-')[0];
    const entries = this.voices.map((v) => ({ ...v, name: voiceName(v.id), label: localeLabel(v.locale), multi: v.id.includes('Multilingual') }))
      .filter((v) => !q || `${v.id} ${v.name} ${v.label}`.toLowerCase().includes(q));
    const groups = new Map();
    const add = (title, v) => { if (!groups.has(title)) groups.set(title, []); groups.get(title).push(v); };
    const rest = [];
    for (const id of this.state.recentVoices ?? []) {
      const v = entries.find((x) => x.id === id);
      if (v) add(t('groupRecent'), v);
    }
    for (const v of entries) {
      if (base && v.locale.toLowerCase().startsWith(`${base}-`)) add(t('groupPageLanguage'), v);
      else if (v.multi) add(t('groupMultilingual'), v);
      else rest.push(v);
    }
    rest.sort((a, b) => a.label.localeCompare(b.label, uiLocale() === 'zh' ? 'zh-CN' : 'en') || a.name.localeCompare(b.name));
    for (const v of rest) add(v.label, v);

    const nodes = [];
    for (const [title, items] of groups) {
      nodes.push(h('div', { class: 'group' }, title));
      for (const v of items) {
        nodes.push(h('button', {
          class: 'item', type: 'button', role: 'option', 'data-id': v.id,
          onclick: () => { this.state.voice = v.id; this.onAction('voice', { id: v.id }); this.#render(); },
        }, icon('check'), h('span', { class: 'name' }, v.name), h('span', { class: 'meta' }, `${t(v.gender === 'Female' ? 'female' : 'male')} · ${v.multi ? t('multilingual') : v.label}`)));
      }
    }
    list.replaceChildren(...(nodes.length ? nodes : [h('div', { class: 'empty' }, t('noVoiceMatch'))]));
    this.#markCurrentVoice();
    list.querySelector('.item.on')?.scrollIntoView({ block: 'nearest' });
  }

  #markCurrentVoice() {
    for (const item of this.voiceList?.querySelectorAll('.item') ?? []) {
      const on = item.dataset.id === this.state.voice;
      item.classList.toggle('on', on);
      item.setAttribute('aria-selected', String(on));
    }
  }

  #buildMorePanel(panel) {
    const set = (key, value) => {
      this.state[key] = value;
      this.onAction('setting', { key, value });
      this.#render();
    };
    const chip = (label, attrs, onclick) => h('button', { class: 'chip', type: 'button', ...attrs, onclick }, label);
    const row = (label, ...children) => h('div', { class: 'row' }, h('span', { class: 'label' }, label), ...children);
    const option = (key, label) => {
      const box = h('input', { type: 'checkbox', onchange: (ev) => set(key, ev.target.checked) });
      box.checked = !!this.state[key];
      return h('label', { class: 'option' }, box, h('span', {}, label));
    };

    const setVolume = (ev, final) => {
      const volume = Number(ev.target.value) / 100;
      this.state.volume = volume;
      this.onAction('volume', { volume, final });
      this.#render();
    };
    this.volSlider = h('input', {
      type: 'range', min: 0, max: 100, step: 5, 'aria-label': t('volume'),
      oninput: (ev) => setVolume(ev, false),
      onchange: (ev) => setVolume(ev, true),
    });
    this.volValue = h('span', { class: 'value' });

    this.sleepChips = SLEEP_CHOICES.map(([value, key, n]) => chip(t(key, n), { 'data-sleep': value }, () => {
      const minutes = Number(value) || 0;
      this.state.sleep = value === 'block' ? { kind: 'block' } : minutes ? { kind: 'time', minutes, at: Date.now() + minutes * 60000 } : null;
      this.onAction('sleep', { kind: value === 'block' ? 'block' : minutes ? 'time' : '', minutes });
      this.#render();
    }));
    this.sleepNote = h('div', { class: 'sub' });

    this.swatches = HIGHLIGHT_COLORS.map((color) => h('button', {
      class: `swatch ${color}`, type: 'button', 'data-color': color, title: t(COLOR_KEYS[color]), 'aria-label': t('highlightColor', t(COLOR_KEYS[color])),
      onclick: () => set('hlColor', color),
    }));
    this.modeChips = MODE_CHOICES.map(([value, key]) => chip(t(key), { 'data-mode': value }, () => set('hlMode', value)));

    this.hint = h('div', { class: 'hint' });
    panel.append(
      row(t('volume'), this.volSlider, this.volValue),
      h('div', { class: 'section' }, h('div', { class: 'label' }, t('sleepTimer')), h('div', { class: 'chips left' }, ...this.sleepChips), this.sleepNote),
      h('div', { class: 'section' },
        row(t('highlight'), h('div', { class: 'swatches' }, ...this.swatches)),
        h('div', { class: 'chips left' }, ...this.modeChips)),
      h('div', { class: 'section' },
        option('autoScroll', t('optAutoScroll')),
        option('autoLang', t('optAutoLang')),
        option('cleanText', t('optCleanText')),
        option('readCode', t('optReadCode')),
        h('button', { class: 'link start', type: 'button', onclick: () => chrome.runtime.sendMessage({ to: 'sw', type: 'openOptions' }).catch(() => {}) }, t('moreSettings'))),
      this.hint,
    );
    this.#syncMorePanel();
    this.#fillHints(this.hint);
  }

  #syncMorePanel() {
    const s = this.state;
    if (!this.volSlider) return;
    const percent = Math.round((s.volume ?? 1) * 100);
    if (this.volSlider.matches(':active') === false) this.volSlider.value = String(percent);
    this.volValue.textContent = `${percent}%`;
    const sleep = s.sleep?.kind === 'block' ? 'block' : s.sleep?.kind === 'time' ? String(s.sleep.minutes) : '';
    for (const c of this.sleepChips) c.classList.toggle('on', c.dataset.sleep === sleep);
    this.sleepNote.textContent = s.sleep ? this.#sleepText() : '';
    this.sleepNote.hidden = !s.sleep;
    for (const b of this.swatches) b.classList.toggle('on', b.dataset.color === s.hlColor);
    for (const c of this.modeChips) c.classList.toggle('on', c.dataset.mode === s.hlMode);
  }

  #sleepText() {
    const sleep = this.state.sleep;
    if (!sleep) return '';
    if (sleep.kind === 'block') return t('sleepBlockNote');
    const at = new Date(sleep.at);
    return t('sleepTimeNote', `${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`);
  }

  // The shortcuts are shown as they are really set up (they can be changed, and differ on a Mac).
  async #fillHints(hint) {
    if (!this.shortcuts) {
      try {
        const res = await chrome.runtime.sendMessage({ to: 'sw', type: 'shortcuts' });
        this.shortcuts = res && !res.error ? res : {};
      } catch {
        this.shortcuts = {};
      }
    }
    const k = this.shortcuts;
    hint.replaceChildren(
      h('div', {}, h('kbd', {}, 'Alt'), t('hintAltClick')),
      h('div', {}, t('hintContextMenu')),
      h('div', {}, ...keys(k.toggle), t('hintToggle')),
      h('div', {}, ...keys(k.pause), t('hintPause')),
      h('div', {}, ...keys(k['prev-sentence']), t('hintAnd'), ...keys(k['next-sentence']), t('hintSentences')),
      h('div', {}, t('hintChange')),
    );
  }

  // ---- position

  #place() {
    if (!this.host) return;
    const width = this.el.bar.offsetWidth || 320, height = this.el.bar.offsetHeight || BAR_HEIGHT;
    const half = Math.min(width / 2 + 8, window.innerWidth / 2);
    const cx = Math.min(window.innerWidth - half, Math.max(half, this.pos.cx * window.innerWidth));
    const top = Math.min(Math.max(8, window.innerHeight - height - 8), Math.max(8, this.pos.top));
    // In the lower half of the window notices and panels open upwards, so they stay on screen.
    const up = top + height / 2 > window.innerHeight / 2;
    this.el.wrap.classList.toggle('up', up);
    this.host.style.setProperty('left', `${cx}px`, 'important');
    this.host.style.setProperty('top', up ? 'auto' : `${top}px`, 'important');
    this.host.style.setProperty('bottom', up ? `${window.innerHeight - top - height}px` : 'auto', 'important');
  }

  #makeDraggable(bar) {
    let drag = null;
    bar.addEventListener('pointerdown', (ev) => {
      if (ev.button !== 0 || ev.target.closest('button, input')) return;
      drag = { x: ev.clientX, y: ev.clientY, cx: this.pos.cx * window.innerWidth, top: this.pos.top, moved: false };
      bar.setPointerCapture(ev.pointerId);
    });
    bar.addEventListener('pointermove', (ev) => {
      if (!drag) return;
      const dx = ev.clientX - drag.x, dy = ev.clientY - drag.y;
      if (!drag.moved && Math.hypot(dx, dy) < 4) return;
      drag.moved = true;
      bar.classList.add('dragging');
      this.pos = { cx: (drag.cx + dx) / window.innerWidth, top: drag.top + dy };
      this.#place();
    });
    const end = () => {
      if (!drag) return;
      const moved = drag.moved;
      drag = null;
      bar.classList.remove('dragging');
      if (moved) saveSettings({ barPos: this.pos });
    };
    bar.addEventListener('pointerup', end);
    bar.addEventListener('pointercancel', end);
  }
}
