// Text preparation: cleans up block text (keeping a map back to the DOM), finds sentences, and
// groups blocks into "chunks" — the units that are sent to the speech service one request each.

// Chunk size is measured in rough "speech units" so that a chunk is a similar amount of audio in
// any language: a CJK character takes about as long to say as two Latin letters.
const MAX_UNITS = 450; // hard cap for one request (~30-45 s of speech)
const MERGE_UNITS = 300; // short neighbouring blocks are merged up to this size

const isCjk = (c) => (c >= 0x2e80 && c <= 0x9fff) || (c >= 0xac00 && c <= 0xd7af) || (c >= 0xf900 && c <= 0xfaff) || (c >= 0xff00 && c <= 0xffef);

export function units(text, from = 0, to = text.length) {
  let n = 0;
  for (let i = from; i < to; i++) n += isCjk(text.charCodeAt(i)) ? 2.2 : 1;
  return n;
}

const isSpace = (c) => c === 0x20 || (c >= 0x09 && c <= 0x0d) || c === 0xa0 || c === 0x1680 || (c >= 0x2000 && c <= 0x200a) || c === 0x2028 || c === 0x2029 || c === 0x202f || c === 0x205f || c === 0x3000;
// Zero-width, control and private-use (icon font) characters: nothing to say, and some are not
// valid in the request.
const isJunk = (c) => c < 0x20 || (c >= 0x7f && c <= 0x9f) || c === 0xad || (c >= 0xe000 && c <= 0xf8ff) || (c >= 0x200b && c <= 0x200f) || (c >= 0x202a && c <= 0x202e) || (c >= 0x2060 && c <= 0x2064) || c === 0xfeff || c >= 0xfffc;
const ENDS_WITH_PUNCTUATION = /[.!?。！？…:：;；,，、—–-]["'”’）)\]】》」』]*$/;

/**
 * Joins the text nodes of a block into clean text: runs of whitespace collapse to one space,
 * invisible characters are dropped. `idx[i]`/`off[i]` say which run and which offset character
 * `i` came from (idx -1 for characters that were inserted and have no place in the DOM).
 * A run's `sep` asks for a separator before it: 1 = space, 2 = table-cell break.
 * @param {{ text: string, base?: number, sep?: number }[]} runs
 */
export function normalizeRuns(runs) {
  const chars = [], idx = [], off = [];
  let pendingSpace = false;
  const emit = (c, r, o) => { chars.push(c); idx.push(r); off.push(o); };
  runs.forEach((run, r) => {
    const { text } = run, base = run.base ?? 0;
    if (run.sep === 1 && chars.length) pendingSpace = true;
    let cellBreak = run.sep === 2 && chars.length > 0;
    for (let i = 0; i < text.length; i++) {
      const c = text.charCodeAt(i);
      if (isSpace(c)) { if (chars.length) pendingSpace = true; continue; }
      if (isJunk(c)) continue;
      let pair = false;
      if (c >= 0xd800 && c <= 0xdbff) {
        const d = text.charCodeAt(i + 1);
        if (!(d >= 0xdc00 && d <= 0xdfff)) continue; // lone surrogate
        pair = true;
      } else if (c >= 0xdc00 && c <= 0xdfff) {
        continue;
      }
      if (cellBreak) {
        cellBreak = false;
        pendingSpace = false;
        const last = chars[chars.length - 1];
        if (!ENDS_WITH_PUNCTUATION.test(last)) emit(isCjk(last.charCodeAt(0)) ? '，' : ',', -1, 0);
        if (!isCjk(last.charCodeAt(0))) emit(' ', -1, 0);
      }
      if (pendingSpace) { emit(' ', -1, 0); pendingSpace = false; }
      emit(text[i], r, base + i);
      if (pair) { emit(text[i + 1], r, base + i + 1); i++; }
    }
  });
  return { text: chars.join(''), idx: Int32Array.from(idx), off: Int32Array.from(off) };
}

// ---- text that is tidied up before it is spoken

const URL = String.raw`\b(?:https?:\/\/|www\.)[^\s<>"'“”‘’　-〿＀-￯一-鿿]+`;
const EMOJI = String.raw`[\p{Extended_Pictographic}\u{1f1e6}-\u{1f1ff}\u{1f3fb}-\u{1f3ff}️⃣]+`;
// 1: a web address; 2: emoji; 3: a row of one decorative symbol ("-----", "*****");
// 4: a long row of dots; 5: one punctuation mark repeated ("!!!!", "。。。").
const TIDY = new RegExp(`(${URL})|(${EMOJI})|([-=_*#+|\\\\/<>^·•—–─━═~])\\3{2,}|(\\.{4,})|([!?！？。，,、～])\\5{2,}`, 'gu');

/** Where the site name sits inside a web address: [start, end), or null when there is none worth reading alone. */
function hostSpan(url) {
  const m = /^(?:https?:\/\/)?(?:[^/?#@]*@)?(?:www\.)?([^/?#:]+)/i.exec(url);
  if (!m || !m[1].includes('.')) return null;
  return [m[0].length - m[1].length, m[0].length];
}

/**
 * Makes block text pleasant to listen to: of a web address only the site name is read, emoji
 * and rows of decorative symbols are skipped, repeated punctuation is said once. Takes and
 * returns the `{ text, idx, off }` shape of normalizeRuns, so every character that is kept
 * still points at its place in the DOM.
 */
export function simplifySpeech(src) {
  const { text, idx, off } = src;
  const chars = [], ni = [], no = [];
  const emit = (c, i, o) => {
    if (c === ' ' && (!chars.length || chars[chars.length - 1] === ' ')) return;
    chars.push(c); ni.push(i); no.push(o);
  };
  const copy = (from, to) => { for (let k = from; k < to; k++) emit(text[k], idx[k], off[k]); };
  let last = 0, changed = false;
  for (const m of text.matchAll(TIDY)) {
    const from = m.index;
    let to = from + m[0].length, keep = [from, from], gap = false;
    if (m[1]) {
      // Punctuation right after an address belongs to the sentence, not to the address.
      const url = m[1].replace(/[.,;:!?)\]}'"]+$/, '');
      const host = hostSpan(url);
      if (!host) continue;
      to = from + url.length;
      keep = [from + host[0], from + host[1]];
    } else if (m[3]) {
      gap = true;
    } else if (m[4]) {
      keep = [from, from + 3];
    } else if (m[5]) {
      keep = [from, from + 1];
    }
    copy(last, from);
    copy(keep[0], keep[1]);
    if (gap) emit(' ', -1, 0);
    last = to;
    changed = true;
  }
  if (!changed) return src;
  copy(last, text.length);
  if (chars[chars.length - 1] === ' ') { chars.pop(); ni.pop(); no.pop(); }
  return { text: chars.join(''), idx: Int32Array.from(ni), off: Int32Array.from(no) };
}

const segmenters = new Map();
function segmenter(lang) {
  let s = segmenters.get(lang);
  if (!s) {
    try { s = new Intl.Segmenter(lang || undefined, { granularity: 'sentence' }); } catch { s = new Intl.Segmenter(undefined, { granularity: 'sentence' }); }
    segmenters.set(lang, s);
  }
  return s;
}

/** Splits one over-long sentence at clause punctuation or spaces so every part fits `max` units. */
function splitLong(text, from, to, max) {
  const out = [];
  let start = from;
  while (units(text, start, to) > max) {
    let n = 0, cut = -1, soft = -1, i = start;
    for (; i < to; i++) {
      n += isCjk(text.charCodeAt(i)) ? 2.2 : 1;
      if (n > max) break;
      const ch = text[i];
      if (',，;；、:：'.includes(ch)) cut = i + 1;
      else if (ch === ' ') soft = i + 1;
    }
    const at = cut > start ? cut : soft > start ? soft : Math.max(i, start + 1);
    out.push([start, at]);
    start = at;
  }
  if (start < to) out.push([start, to]);
  return out;
}

/**
 * Sentence ranges of `text` within [from, to), with surrounding whitespace trimmed off.
 * @returns {[number, number][]}
 */
export function sentenceRanges(text, lang, from = 0, to = text.length, max = MAX_UNITS) {
  const out = [];
  for (const { segment, index } of segmenter(lang).segment(text.slice(from, to))) {
    let s = from + index, e = s + segment.length;
    while (s < e && text[s] === ' ') s++;
    while (e > s && text[e - 1] === ' ') e--;
    if (e <= s) continue;
    if (units(text, s, e) > max) out.push(...splitLong(text, s, e, max));
    else out.push([s, e]);
  }
  return out;
}

/** Greedily packs consecutive sentences into pieces of at most `max` units. */
export function packSentences(text, sentences, max = MAX_UNITS) {
  const pieces = [];
  let cur = null;
  for (const sen of sentences) {
    if (cur && units(text, cur.from, sen[1]) <= max) {
      cur.to = sen[1];
      cur.sentences.push(sen);
    } else {
      cur = { from: sen[0], to: sen[1], sentences: [sen] };
      pieces.push(cur);
    }
  }
  return pieces;
}

/** What to put between two blocks so the voice pauses as it would at a paragraph break. */
export function joiner(textSoFar) {
  if (ENDS_WITH_PUNCTUATION.test(textSoFar)) return ' ';
  return isCjk(textSoFar.charCodeAt(textSoFar.length - 1)) ? '。' : '. ';
}

/**
 * @typedef {object} Chunk
 * @property {string} text what is sent to the speech service
 * @property {string} lang the language it is read in
 * @property {Text[]} nodes
 * @property {Int32Array} idx index into `nodes` per character (-1: inserted)
 * @property {Int32Array} off offset inside that node per character
 * @property {{ block: object, start: number, end: number, blockStart: number }[]} parts which block each stretch of the chunk comes from
 * @property {[number, number][]} sentences
 */

/** A lazily built sequence of chunks, starting at a position in the page. */
export class Plan {
  /**
   * @param {import('./extract.js').BlockSource} source
   * @param {{ block: object, offset?: number } | null} start
   * @param {string} lang the language of the text as a whole
   * @param {((block: object, text: string) => string) | null} langOf the language of one block,
   *   when blocks in another language are to be read by a voice of their own
   */
  constructor(source, start, lang, langOf = null) {
    this.source = source;
    this.lang = lang;
    this.langOf = langOf;
    this.chunks = [];
    this.pending = []; // pieces not yet placed in a chunk
    this.nextBlock = start?.block ?? null;
    this.firstOffset = start?.offset ?? 0;
    this.exhausted = !this.nextBlock;
  }

  /** @returns {Chunk | null} null past the end */
  chunk(i) {
    while (this.chunks.length <= i && this.#build());
    return this.chunks[i] ?? null;
  }

  /** Text of the first `count` chunks, for language detection. */
  sample(count = 2) {
    let text = '';
    for (let i = 0; i < count; i++) text += `${this.chunk(i)?.text ?? ''} `;
    return text;
  }

  // Cuts the next block into pieces and queues them. Returns false when the page has no more.
  #fill() {
    while (!this.exhausted) {
      const block = this.nextBlock;
      if (!block.nodes[0].isConnected) { this.exhausted = true; break; }
      this.nextBlock = this.source.next(block);
      if (!this.nextBlock) this.exhausted = true;
      const bt = this.source.text(block);
      const from = Math.min(this.firstOffset, bt?.text.length ?? 0);
      this.firstOffset = 0;
      if (!bt) continue;
      const lang = this.langOf?.(block, bt.text) || this.lang;
      const pieces = packSentences(bt.text, sentenceRanges(bt.text, lang, from));
      if (!pieces.length) continue;
      for (const p of pieces) this.pending.push({ block, bt, lang, ...p });
      return true;
    }
    return false;
  }

  #build() {
    if (!this.pending.length && !this.#fill()) return false;
    const taken = [this.pending.shift()];
    let size = units(taken[0].bt.text, taken[0].from, taken[0].to);
    for (;;) {
      if (!this.pending.length && !this.#fill()) break;
      const next = this.pending[0];
      const add = units(next.bt.text, next.from, next.to);
      // One chunk is one request with one voice, so it never mixes languages.
      if (next.lang !== taken[0].lang || size + add > MERGE_UNITS) break;
      taken.push(this.pending.shift());
      size += add;
    }
    this.chunks.push(assemble(taken));
    return true;
  }
}

function assemble(pieces) {
  let text = '';
  const nodes = [], idx = [], off = [], parts = [], sentences = [];
  let lastBlock = null, nodeBase = 0;
  for (const p of pieces) {
    if (text) {
      const sep = p.block === lastBlock ? ' ' : joiner(text);
      text += sep;
      for (let i = 0; i < sep.length; i++) { idx.push(-1); off.push(0); }
    }
    if (p.block !== lastBlock) {
      nodeBase = nodes.length;
      nodes.push(...p.bt.nodes);
      lastBlock = p.block;
    }
    const start = text.length;
    text += p.bt.text.slice(p.from, p.to);
    for (let i = p.from; i < p.to; i++) {
      idx.push(p.bt.idx[i] < 0 ? -1 : nodeBase + p.bt.idx[i]);
      off.push(p.bt.off[i]);
    }
    parts.push({ block: p.block, start, end: text.length, blockStart: p.from });
    for (const [s, e] of p.sentences) sentences.push([s - p.from + start, e - p.from + start]);
  }
  return { text, lang: pieces[0].lang, nodes, idx: Int32Array.from(idx), off: Int32Array.from(off), parts, sentences };
}

/**
 * DOM ranges covering characters [from, to) of a chunk: one range per text node, so nothing
 * that was skipped between two nodes gets highlighted.
 * @returns {Range[]}
 */
export function rangesFor(chunk, from, to) {
  const ranges = [];
  let node = -1, start = 0, end = 0;
  const flush = () => {
    if (node < 0) return;
    const n = chunk.nodes[node];
    if (n.isConnected && end <= n.data.length) {
      const r = n.ownerDocument.createRange();
      r.setStart(n, start);
      r.setEnd(n, end);
      ranges.push(r);
    }
  };
  for (let i = Math.max(0, from); i < Math.min(to, chunk.text.length); i++) {
    const k = chunk.idx[i];
    if (k < 0) continue;
    if (k !== node) {
      flush();
      node = k;
      start = chunk.off[i];
    }
    end = chunk.off[i] + 1;
  }
  flush();
  return ranges;
}
