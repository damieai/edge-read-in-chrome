// Paints the current sentence and word, and keeps them on screen.
import { BAR_HOST_ID } from '../shared/constants.js';
import cssText from './content.css';

const NAMES = { sentence: 'era-sentence', word: 'era-word', sentenceDark: 'era-sentence-dark', wordDark: 'era-word-dark' };
const supported = typeof Highlight === 'function' && !!globalThis.CSS?.highlights;

export class Highlighter {
  constructor() {
    this.layers = null;
    this.styled = new WeakSet();
  }

  #ensure() {
    if (this.layers || !supported) return;
    this.layers = {};
    for (const [key, name] of Object.entries(NAMES)) {
      const h = new Highlight();
      h.priority = key.startsWith('word') ? 2 : 1;
      CSS.highlights.set(name, h);
      this.layers[key] = h;
    }
  }

  // ::highlight() rules don't reach into shadow trees, so each one that holds text gets its own copy.
  #styleRoot(range) {
    const root = range.startContainer.getRootNode();
    if (root.nodeType !== 11 || this.styled.has(root)) return;
    this.styled.add(root);
    try {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(cssText);
      root.adoptedStyleSheets = [...root.adoptedStyleSheets, sheet];
    } catch {
      const style = document.createElement('style');
      style.textContent = cssText;
      root.appendChild(style);
    }
  }

  /** @param {Range[]} sentence @param {Range[]} word @param {boolean} dark light-on-dark page */
  set(sentence, word, dark) {
    this.#ensure();
    if (!this.layers) return;
    for (const h of Object.values(this.layers)) h.clear();
    for (const r of sentence) { this.#styleRoot(r); this.layers[dark ? 'sentenceDark' : 'sentence'].add(r); }
    for (const r of word) this.layers[dark ? 'wordDark' : 'word'].add(r);
  }

  clear() {
    if (this.layers) for (const h of Object.values(this.layers)) h.clear();
  }

  dispose() {
    if (!this.layers) return;
    for (const name of Object.values(NAMES)) CSS.highlights.delete(name);
    this.layers = null;
  }
}

/** True when the text of `el` is light (so the page behind it is dark). */
export function isDarkBackground(el) {
  const m = /rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/.exec(getComputedStyle(el).color);
  if (!m) return false;
  return (0.2126 * m[1] + 0.7152 * m[2] + 0.0722 * m[3]) / 255 > 0.6;
}

function scrollerOf(node) {
  for (let el = node.parentElement; el && el !== document.body && el !== document.documentElement; el = el.parentElement) {
    if (el.scrollHeight > el.clientHeight + 8) {
      const o = getComputedStyle(el).overflowY;
      if (o === 'auto' || o === 'scroll' || o === 'overlay') return el;
    }
  }
  return null;
}

const NAV_KEYS = new Set(['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' ']);
const fromBar = (ev) => ev.composedPath().some((n) => n.id === BAR_HOST_ID);

/**
 * Scrolls the page to follow the reading position — until the user scrolls away themselves.
 * Following resumes on its own once the reading position is back in view.
 */
export class Follower {
  /** @param {(following: boolean) => void} onChange */
  constructor(onChange) {
    this.onChange = onChange;
    this.enabled = true;
    this.following = true;
    this.intentAt = 0;
    this.autoAt = 0;
    this.userScrollAt = 0;
    this.topInset = 72; // room for the toolbar
    const intent = (ev) => { if (!fromBar(ev)) this.intentAt = performance.now(); };
    this.listeners = [
      ['wheel', intent], ['touchmove', intent], ['pointerdown', intent],
      ['keydown', (ev) => { if (NAV_KEYS.has(ev.key) && !fromBar(ev)) this.intentAt = performance.now(); }],
      // A scroll is the user's when they did something after our own last scroll and just now.
      ['scroll', () => {
        const now = performance.now();
        if (this.intentAt > this.autoAt && now - this.intentAt < 1500) {
          this.userScrollAt = now;
          this.#setFollowing(false);
        }
      }],
    ];
    this.attached = false;
  }

  attach() {
    if (this.attached) return;
    this.attached = true;
    for (const [type, fn] of this.listeners) window.addEventListener(type, fn, { capture: true, passive: true });
  }

  detach() {
    if (!this.attached) return;
    this.attached = false;
    for (const [type, fn] of this.listeners) window.removeEventListener(type, fn, { capture: true });
  }

  #setFollowing(v) {
    if (this.following === v) return;
    this.following = v;
    this.onChange(v);
  }

  /** The visible band a range should sit in, and the element that scrolls it. */
  #frame(range) {
    const scroller = scrollerOf(range.startContainer);
    let top = this.topInset, bottom = window.innerHeight;
    if (scroller) {
      const r = scroller.getBoundingClientRect();
      top = Math.max(top, r.top);
      bottom = Math.min(bottom, r.bottom);
    }
    return { scroller, top, bottom };
  }

  /**
   * Brings a range into view if it has left the comfortable part of the viewport.
   * `strict` only reacts when the range is cut off entirely (used per word).
   */
  reveal(range, { force = false, strict = false } = {}) {
    if (!range || document.visibilityState !== 'visible') return;
    const rect = range.getBoundingClientRect();
    if (!rect.width && !rect.height) return;
    const { scroller, top, bottom } = this.#frame(range);
    const height = bottom - top;
    const visible = rect.bottom > top && rect.top < bottom;
    if (force) this.#setFollowing(true);
    else if (!this.following) {
      // Once the user has stopped scrolling with the reading position on screen, follow again.
      if (visible && performance.now() - this.userScrollAt > 1200) this.#setFollowing(true);
      return;
    }
    if (!this.enabled && !force) return;
    const margin = strict ? 0 : Math.min(120, height * 0.18);
    const comfortable = rect.top >= top + (strict ? 0 : 8) && rect.bottom <= bottom - margin;
    if (comfortable && !force) return;
    // Put the start of the range about a third of the way down.
    const delta = rect.top - (top + height * 0.3);
    if (Math.abs(delta) < 4) return;
    const smooth = Math.abs(delta) < window.innerHeight * 2.5 && !matchMedia('(prefers-reduced-motion: reduce)').matches;
    this.autoAt = performance.now();
    (scroller ?? window).scrollBy({ top: delta, behavior: smooth ? 'smooth' : 'instant' });
  }

  /** Called when reading jumps somewhere on purpose: following is on again. */
  resume() {
    this.#setFollowing(true);
  }
}
