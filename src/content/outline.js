// Measures the whole text a reading covers, so the toolbar can show how far along it is. The
// walk over the page runs in short slices between other work: a long page costs no visible
// pause, and until the walk has finished there simply is no progress figure.
import { units } from './chunker.js';

const SLICE_MS = 6;

export class Outline {
  /**
   * @param {import('./extract.js').BlockSource} source
   * @param {{ onBlock?: (block: object, text: string) => void, onDone?: () => void }} [hooks]
   *   `onBlock` sees every block once, in reading order
   */
  constructor(source, { onBlock, onDone } = {}) {
    this.source = source;
    this.onBlock = onBlock;
    this.onDone = onDone;
    this.before = new WeakMap(); // first text node of a block -> units of text before that block
    this.total = 0;
    this.done = false;
    this.cursor = null;
    this.timer = setTimeout(() => this.#slice(), 30);
  }

  cancel() {
    clearTimeout(this.timer);
    this.timer = 0;
    this.onBlock = this.onDone = undefined;
  }

  #slice() {
    const started = performance.now();
    let block = this.cursor ? this.source.next(this.cursor) : this.source.first();
    while (block) {
      const text = this.source.text(block)?.text ?? '';
      this.before.set(block.nodes[0], this.total);
      this.total += units(text);
      this.onBlock?.(block, text);
      this.cursor = block;
      if (performance.now() - started > SLICE_MS) {
        this.timer = setTimeout(() => this.#slice(), 16);
        return;
      }
      block = this.source.next(block);
    }
    this.done = true;
    this.cursor = null;
    this.onDone?.();
  }

  /**
   * How much of the text lies before character `offset` of a block.
   * @returns {{ fraction: number, left: number } | null} `left` in speech units; null while unknown
   */
  at(block, blockText, offset) {
    if (!this.done || !this.total) return null;
    const before = this.before.get(block.nodes[0]);
    if (before === undefined) return null;
    const read = Math.min(this.total, before + units(blockText, 0, offset));
    return { fraction: read / this.total, left: this.total - read };
  }
}
