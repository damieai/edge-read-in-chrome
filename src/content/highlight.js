// Paints the current sentence and word, and keeps them on screen.
import { BAR_HOST_ID } from '../shared/constants.js';
import cssText from './content.css';

const supported = typeof Highlight === 'function' && !!globalThis.CSS?.highlights;

/** Name of the highlight (see content.css) for a kind ('sentence' | 'word'), a color and a page tone. */
export function highlightName(kind, color, dark) {
  return `era-${kind}${color && color !== 'yellow' ? `-${color}` : ''}${dark ? '-dark' : ''}`;
}

export class Highlighter {
  constructor() {
    this.layers = new Map(); // highlight name -> Highlight
    this.styled = new WeakSet();
    this.color = 'yellow';
    this.mode = 'both'; // 'both' | 'sentence' | 'word' | 'off'
  }

  #layer(kind, dark) {
    const name = highlightName(kind, this.color, dark);
    let h = this.layers.get(name);
    if (!h) {
      h = new Highlight();
      h.priority = kind === 'word' ? 2 : 1;
      CSS.highlights.set(name, h);
      this.layers.set(name, h);
    }
    return h;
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
    if (!supported) return;
    this.clear();
    const paint = (kind, ranges) => {
      if (!ranges.length) return;
      const layer = this.#layer(kind, dark);
      for (const r of ranges) { this.#styleRoot(r); layer.add(r); }
    };
    if (this.mode === 'both' || this.mode === 'sentence') paint('sentence', sentence);
    if (this.mode === 'both' || this.mode === 'word') paint('word', word);
  }

  clear() {
    for (const h of this.layers.values()) h.clear();
  }

  dispose() {
    for (const name of this.layers.keys()) CSS.highlights.delete(name);
    this.layers.clear();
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
  /**
   * @param {(following: boolean) => void} onChange
   * @param {() => { top: number, bottom: number }} insets how much of the viewport's top and
   *   bottom is taken by the toolbar right now
   */
  constructor(onChange, insets = () => ({ top: 0, bottom: 0 })) {
    this.onChange = onChange;
    this.insets = insets;
    this.enabled = true;
    this.following = true;
    this.intentAt = 0;
    this.autoAt = 0;
    this.userScrollAt = 0;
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
    const inset = this.insets();
    let top = inset.top, bottom = window.innerHeight - inset.bottom;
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
