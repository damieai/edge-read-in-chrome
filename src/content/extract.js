// Turns the page into "blocks": runs of text nodes that belong to the same paragraph-like
// element (a paragraph, a heading, a list item, a table row…). Blocks are found lazily, one at
// a time, so a long page costs nothing until it is actually read.
import { isReachable, makeReject, nextNode, parentFlat, prevNode } from './dom-walk.js';
import { normalizeRuns, simplifySpeech } from './chunker.js';

const SEP_NONE = 0, SEP_SPACE = 1, SEP_CELL = 2;
const hasText = (node) => /\S/.test(node.data);
// Blocks without a single letter or digit (rules, bullets, "★★★") are not worth a request.
const SPEAKABLE = /[\p{L}\p{N}]/u;

/**
 * @typedef {{ el: Element, nodes: Text[], seps: number[] }} Block
 * @typedef {{ text: string, nodes: Text[], idx: Int32Array, off: Int32Array }} BlockText
 */

export class BlockSource {
  /**
   * @param {{ root: Node, semantic: boolean, readCode: boolean, clean?: boolean, limit?: Range | null }} opts
   * `clean` tidies the text for listening (see simplifySpeech).
   * `limit` restricts reading to a range (used for "read selection").
   */
  constructor({ root, semantic, readCode, clean = false, limit = null }) {
    this.root = root;
    this.semantic = semantic;
    this.readCode = readCode;
    this.clean = clean;
    this.limit = limit;
    this.reject = makeReject({ semantic, readCode });
    this.info = new WeakMap();
  }

  /** Whether a walk from the root would arrive at this node. */
  reaches(node) {
    return isReachable(node, this.root, this.reject);
  }

  // The paragraph-like ancestor of a text node, plus the nearest "atomic" inline ancestor
  // (inline-block, table cell…) which tells neighbouring pieces of text apart.
  #info(node) {
    let info = this.info.get(node);
    if (info) return info;
    let atom = null, el = null;
    for (let p = parentFlat(node); p && p.nodeType === 1; p = parentFlat(p)) {
      const d = getComputedStyle(p).display;
      if (d === 'table-cell') {
        atom ??= p; // cells of one row are read together, row by row
      } else if (d === 'inline' || d === 'contents' || d.startsWith('ruby')) {
        // plain inline: keep climbing
      } else if (d.startsWith('inline')) {
        atom ??= p;
      } else {
        el = p;
        break;
      }
    }
    info = { el: el ?? node.ownerDocument.documentElement, atom };
    this.info.set(node, info);
    return info;
  }

  #inLimit(node) {
    if (!this.limit) return true;
    try { return this.limit.intersectsNode(node); } catch { return true; }
  }

  #pastLimit(node) {
    if (!this.limit) return false;
    try { return this.limit.comparePoint(node, 0) > 0; } catch { return false; }
  }

  /**
   * The first block at or after `node` in document order.
   * @returns {Block | null}
   */
  blockFrom(node) {
    for (let start = node; start;) {
      const block = this.#collect(start);
      if (!block) return null;
      if (this.text(block)) return block;
      start = nextNode(block.nodes.at(-1), this.root, this.reject);
    }
    return null;
  }

  #collect(start) {
    const nodes = [], seps = [];
    let el = null, atom = null, breaks = 0;
    for (let n = start; n; n = nextNode(n, this.root, this.reject)) {
      if (n.nodeType === 1) {
        if (n.localName === 'br') breaks++;
        continue;
      }
      if (n.nodeType !== 3) continue;
      if (this.#pastLimit(n)) break;
      const real = hasText(n) && this.#inLimit(n);
      if (!nodes.length) {
        if (!real) continue;
        ({ el, atom } = this.#info(n));
        nodes.push(n);
        seps.push(SEP_NONE);
        breaks = 0;
        continue;
      }
      const info = this.#info(n);
      if (info.el !== el || breaks >= 2) break;
      if (!this.#inLimit(n)) continue;
      let sep = SEP_NONE;
      if (breaks === 1) sep = SEP_SPACE;
      else if (real && info.atom !== atom) sep = isCell(info.atom) || isCell(atom) ? SEP_CELL : SEP_SPACE;
      nodes.push(n);
      seps.push(sep);
      if (real) { atom = info.atom; breaks = 0; }
    }
    return nodes.length ? { el, nodes, seps } : null;
  }

  first() {
    if (this.limit) {
      const c = this.limit.startContainer;
      const start = c.nodeType === 3 ? c : c.childNodes[this.limit.startOffset] ?? nextNode(deepEnd(c), this.root, this.reject);
      return start ? this.blockFrom(start) : null;
    }
    return this.blockFrom(this.root);
  }

  next(block) {
    const after = nextNode(block.nodes.at(-1), this.root, this.reject);
    return after ? this.blockFrom(after) : null;
  }

  /** The block right before `block`, or null at the start. */
  prev(block) {
    let n = prevNode(block.nodes[0], this.root, this.reject);
    while (n) {
      if (n.nodeType === 3 && hasText(n)) {
        if (this.limit && !this.#inLimit(n)) return null;
        const found = this.blockAround(n);
        if (found && found.nodes[0] !== block.nodes[0]) return found;
      }
      n = prevNode(n, this.root, this.reject);
    }
    return null;
  }

  /** The block that contains a given text node. */
  blockAround(node) {
    const { el } = this.#info(node);
    let start = node, breaks = 0;
    for (let n = prevNode(node, this.root, this.reject); n; n = prevNode(n, this.root, this.reject)) {
      if (n.nodeType === 1) {
        if (n.localName === 'br' && ++breaks >= 2) break;
        continue;
      }
      if (n.nodeType !== 3) continue;
      if (this.#info(n).el !== el) break;
      if (hasText(n)) {
        if (!this.#inLimit(n)) break;
        start = n;
        breaks = 0;
      }
    }
    return this.blockFrom(start);
  }

  /**
   * The readable text of a block with a map from every character back to the DOM.
   * @returns {BlockText | null} null when the block has nothing to say
   */
  text(block) {
    if (block.bt !== undefined) return block.bt;
    const runs = block.nodes.map((node, i) => {
      let from = 0, to = node.data.length;
      if (this.limit) {
        if (node === this.limit.startContainer) from = this.limit.startOffset;
        if (node === this.limit.endContainer) to = this.limit.endOffset;
      }
      return { text: node.data.slice(from, to), base: from, sep: block.seps[i] };
    });
    const out = this.clean ? simplifySpeech(normalizeRuns(runs)) : normalizeRuns(runs);
    block.bt = SPEAKABLE.test(out.text) ? { text: out.text, nodes: block.nodes, idx: out.idx, off: out.off } : null;
    return block.bt;
  }
}

const isCell = (el) => !!el && getComputedStyle(el).display === 'table-cell';

function deepEnd(node) {
  let n = node;
  while (n.lastChild) n = n.lastChild;
  return n;
}

/** Offset in a block's text of a DOM position inside it (the first character at or after it). */
export function blockOffsetOf(bt, node, offset) {
  const i = bt.nodes.indexOf(node);
  if (i === -1) return 0;
  for (let k = 0; k < bt.text.length; k++) {
    if (bt.idx[k] > i || (bt.idx[k] === i && bt.off[k] >= offset)) return k;
  }
  return bt.text.length;
}

/**
 * Picks the part of the page that page-wide reading covers: the main article when the page
 * marks one up and it holds a good share of the text, otherwise the whole body.
 */
export function pickRoot(doc) {
  const body = doc.body ?? doc.documentElement;
  const candidates = [...doc.querySelectorAll('article, main, [role="main"], [itemprop="articleBody"]')]
    .map((el) => ({ el, length: el.innerText?.length ?? 0 }))
    .filter((c) => c.length >= 200)
    .sort((a, b) => b.length - a.length);
  const largest = candidates[0];
  if (!largest || largest.length < (body.innerText?.length ?? 0) * 0.4) return body;
  // Prefer the innermost container that still holds most of that text: an <article> inside
  // <main> is the content itself, without the listings and side panels around it.
  let pick = largest;
  for (const c of candidates) {
    if (c !== pick && pick.el.contains(c.el) && c.length >= largest.length * 0.6) pick = c;
  }
  return pick.el;
}
