// The floating toolbar. It lives in a closed shadow root so page styles can't reach it, and it
// only reports what the user did (`onAction`) — the reader decides what that means.
import { BAR_HOST_ID, MAX_RATE, MIN_RATE } from '../../shared/constants.js';
import { loadSettings, saveSettings } from '../../shared/settings.js';
import { STYLES } from './styles.js';

const ICONS = {
  prev: 'M6 6h2v12H6zm3.5 6 8.5 6V6z',
  next: 'M16 6h2v12h-2zM6 18l8.5-6L6 6z',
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
// Friendlier names for the Chinese voices; other voices show the name from their id.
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

export function voiceName(id) {
  const short = id.split('-').slice(2).join('-').replace(/Neural$/, '');
  return ZH_NAMES[short] ?? short.replace(/Multilingual$/, '').replace(/([a-z])([A-Z])/g, '$1 $2');
}

let languageNames;
function localeLabel(locale) {
  try {
    languageNames ??= new Intl.DisplayNames(['zh-CN'], { type: 'language' });
    return languageNames.of(locale.split('-').slice(0, 2).join('-')) ?? locale;
  } catch {
    return locale;
  }
}

export class Bar {
  /** @param {(action: string, payload?: object) => void} onAction */
  constructor(onAction) {
    this.onAction = onAction;
    this.state = { state: 'buffering', rate: 1, voice: '', lang: '', follow: true, error: '', notice: '', autoScroll: true, readCode: false };
    this.host = null;
    this.open = null; // name of the open panel
    this.voices = null;
    this.query = '';
    this.pos = { cx: 0.5, top: 12 };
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
    root.append(h('style', {}, STYLES), this.#build());
    // Keys typed into the toolbar must not trigger the page's own shortcuts.
    for (const type of ['keydown', 'keyup', 'keypress']) {
      host.addEventListener(type, (ev) => {
        if (type === 'keydown' && ev.key === 'Escape' && this.open) this.#toggle(null);
        ev.stopPropagation();
      });
    }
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
    this.host = null;
    this.open = null;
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
    e.prev = button('prev', '上一段', act('prev'), icon('prev'));
    e.playIcon = icon('play');
    e.pauseIcon = icon('pause');
    e.spinner = h('span', { class: 'spinner' });
    e.play = button('play', '播放', act('toggle'), e.playIcon, e.pauseIcon, e.spinner);
    e.next = button('next', '下一段', act('next'), icon('next'));
    e.rateLabel = h('span', {}, '1.0×');
    e.rate = button('text rate', '朗读速度', () => this.#toggle('rate'), e.rateLabel);
    e.voiceLabel = h('span', { class: 'ellipsis' }, '语音');
    e.voice = button('text voice', '选择语音', () => this.#toggle('voice'), e.voiceLabel, icon('caret'));
    e.more = button('more', '更多选项', () => this.#toggle('more'), icon('more'));
    e.locate = button('locate', '回到朗读位置', act('locate'), icon('locate'));
    e.close = button('close', '关闭大声朗读', act('close'), icon('close'));
    e.noteText = h('span', {});
    e.retry = h('button', { class: 'link', type: 'button', onclick: act('retry') }, '重试');
    e.note = h('div', { class: 'note', role: 'status' }, e.noteText, e.retry);
    e.panel = h('div', { class: 'panel', hidden: true });
    e.grip = h('span', { class: 'grip', title: '拖动工具条' }, icon('grip'));
    e.bar = h('div', { class: 'bar', role: 'toolbar', 'aria-label': '大声朗读' },
      e.grip, e.prev, e.play, e.next, h('span', { class: 'sep' }), e.rate, e.voice, e.more, e.locate, h('span', { class: 'sep' }), e.close);
    this.#makeDraggable(e.bar);
    return h('div', { class: 'wrap' }, e.bar, e.note, e.panel);
  }

  #render() {
    const s = this.state, e = this.el;
    const busy = s.state === 'buffering';
    const running = s.state === 'playing' || busy;
    e.play.dataset.mode = busy ? 'busy' : running ? 'pause' : 'play';
    e.play.title = running ? '暂停' : s.state === 'ended' ? '重新朗读' : '播放';
    e.play.setAttribute('aria-label', e.play.title);
    e.rateLabel.textContent = formatRate(s.rate);
    e.voiceLabel.textContent = s.voice ? voiceName(s.voice) : '语音';
    e.locate.hidden = s.follow;
    const message = s.state === 'error' ? `朗读中断：${s.error || '无法连接语音服务'}` : s.notice;
    e.note.hidden = !message;
    e.note.dataset.kind = s.state === 'error' ? 'error' : 'info';
    e.noteText.textContent = message || '';
    e.retry.hidden = s.state !== 'error';
    for (const name of ['rate', 'voice', 'more']) e[name].setAttribute('aria-expanded', String(this.open === name));
    if (this.open === 'rate') this.#syncRatePanel();
    if (this.open === 'voice') this.#markCurrentVoice();
  }

  // ---- panels

  #toggle(name) {
    this.open = this.open === name ? null : name;
    const panel = this.el.panel;
    panel.replaceChildren();
    panel.hidden = !this.open;
    panel.dataset.kind = this.open ?? '';
    if (this.open === 'rate') this.#buildRatePanel(panel);
    else if (this.open === 'voice') this.#buildVoicePanel(panel);
    else if (this.open === 'more') this.#buildMorePanel(panel);
    this.#render();
  }

  #buildRatePanel(panel) {
    const setRate = (rate, final) => {
      rate = Math.min(MAX_RATE, Math.max(MIN_RATE, Math.round(rate * 100) / 100));
      this.state.rate = rate;
      this.onAction('rate', { rate, final });
      this.#render();
    };
    this.rateValue = h('button', { class: 'big', type: 'button', title: '点击恢复 1.0×', onclick: () => setRate(1, true) }, '');
    this.rateSlider = h('input', {
      type: 'range', min: MIN_RATE, max: MAX_RATE, step: 0.1, 'aria-label': '朗读速度',
      oninput: (ev) => setRate(Number(ev.target.value), false),
      onchange: (ev) => setRate(Number(ev.target.value), true),
    });
    this.rateChips = PRESETS.map((r) => h('button', { class: 'chip', type: 'button', 'data-rate': r, onclick: () => setRate(r, true) }, formatRate(r)));
    panel.append(this.rateValue, this.rateSlider, h('div', { class: 'scale' }, h('span', {}, '慢'), h('span', {}, '快')), h('div', { class: 'chips' }, ...this.rateChips));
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
      type: 'search', class: 'search', placeholder: '搜索语音或语言', 'aria-label': '搜索语音',
      oninput: (ev) => { this.query = ev.target.value; this.#fillVoices(); },
    });
    search.value = this.query;
    this.voiceList = h('div', { class: 'list', role: 'listbox', 'aria-label': '语音' }, h('div', { class: 'empty' }, '正在加载语音…'));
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
      list.replaceChildren(h('div', { class: 'empty' }, '无法获取语音列表，请检查网络后重试。'));
      return;
    }
    const q = this.query.trim().toLowerCase();
    const base = (this.state.lang || '').split('-')[0];
    const entries = this.voices.map((v) => ({ ...v, name: voiceName(v.id), label: localeLabel(v.locale), multi: v.id.includes('Multilingual') }))
      .filter((v) => !q || `${v.id} ${v.name} ${v.label}`.toLowerCase().includes(q));
    const groups = new Map();
    const add = (title, v) => { if (!groups.has(title)) groups.set(title, []); groups.get(title).push(v); };
    const rest = [];
    for (const v of entries) {
      if (base && v.locale.toLowerCase().startsWith(`${base}-`)) add('当前页面语言', v);
      else if (v.multi) add('多语言语音', v);
      else rest.push(v);
    }
    rest.sort((a, b) => a.label.localeCompare(b.label, 'zh-CN') || a.name.localeCompare(b.name));
    for (const v of rest) add(v.label, v);

    const nodes = [];
    for (const [title, items] of groups) {
      nodes.push(h('div', { class: 'group' }, title));
      for (const v of items) {
        nodes.push(h('button', {
          class: 'item', type: 'button', role: 'option', 'data-id': v.id,
          onclick: () => { this.state.voice = v.id; this.onAction('voice', { id: v.id }); this.#render(); },
        }, icon('check'), h('span', { class: 'name' }, v.name), h('span', { class: 'meta' }, `${v.gender === 'Female' ? '女声' : '男声'} · ${v.multi ? '多语言' : v.label}`)));
      }
    }
    list.replaceChildren(...(nodes.length ? nodes : [h('div', { class: 'empty' }, '没有匹配的语音')]));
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
    const option = (key, label) => {
      const box = h('input', { type: 'checkbox', onchange: (ev) => { this.state[key] = ev.target.checked; this.onAction('setting', { key, value: ev.target.checked }); } });
      box.checked = !!this.state[key];
      return h('label', { class: 'option' }, box, h('span', {}, label));
    };
    panel.append(
      option('autoScroll', '朗读时自动滚动页面'),
      option('readCode', '朗读代码块'),
      h('div', { class: 'hint' },
        h('div', {}, h('kbd', {}, 'Alt'), ' + 点击文字：从那一句开始读'),
        h('div', {}, '右键菜单：朗读所选内容 / 从此处开始朗读'),
        h('div', {}, h('kbd', {}, 'Ctrl'), ' + ', h('kbd', {}, 'Shift'), ' + ', h('kbd', {}, 'U'), '：开始 / 停止')),
    );
  }

  // ---- position

  #place() {
    if (!this.host) return;
    const width = this.el.bar.offsetWidth || 320;
    const half = Math.min(width / 2 + 8, window.innerWidth / 2);
    const cx = Math.min(window.innerWidth - half, Math.max(half, this.pos.cx * window.innerWidth));
    const top = Math.min(Math.max(8, window.innerHeight - 56), Math.max(8, this.pos.top));
    this.host.style.setProperty('left', `${cx}px`, 'important');
    this.host.style.setProperty('top', `${top}px`, 'important');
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
