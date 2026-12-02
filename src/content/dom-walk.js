// Document-order traversal over the *rendered* tree: it goes into shadow roots and follows
// slots, and it skips whole subtrees that should not be read.
import { BAR_HOST_ID } from '../shared/constants.js';

// Slots of closed shadow roots don't show up in node.assignedSlot, so remember them on the way down.
const slotOf = new WeakMap();

export function shadowOf(el) {
  if (el.shadowRoot) return el.shadowRoot;
  try {
    return globalThis.chrome?.dom?.openOrClosedShadowRoot?.(el) ?? null;
  } catch {
    return null;
  }
}

const assignedSlot = (node) => node.assignedSlot ?? slotOf.get(node) ?? null;

export function kids(node) {
  if (node.nodeType === 1) {
    const root = shadowOf(node);
    if (root) return root.childNodes;
    if (node.localName === 'slot') {
      const assigned = node.assignedNodes();
      if (assigned.length) {
        for (const n of assigned) slotOf.set(n, node);
        return assigned;
      }
    }
  }
  return node.childNodes;
}

export function parentFlat(node) {
  const slot = assignedSlot(node);
  if (slot) return slot;
  const p = node.parentNode;
  return p && p.nodeType === 11 && p.host ? p.host : p;
}

function sibling(node, dir) {
  const slot = assignedSlot(node);
  if (slot) {
    const assigned = slot.assignedNodes();
    return assigned[assigned.indexOf(node) + dir] ?? null;
  }
  return dir > 0 ? node.nextSibling : node.previousSibling;
}

const visitable = (n, reject) => n.nodeType === 3 || (n.nodeType === 1 && !reject(n));

/** Next node in document order (pre-order), never entering rejected elements, never leaving `root`. */
export function nextNode(node, root, reject) {
  if (node.nodeType === 1) {
    for (const k of kids(node)) if (visitable(k, reject)) return k;
  }
  for (let n = node; n && n !== root; n = parentFlat(n)) {
    for (let s = sibling(n, 1); s; s = sibling(s, 1)) if (visitable(s, reject)) return s;
  }
  return null;
}

function deepLast(node, reject) {
  for (let n = node; ;) {
    if (n.nodeType !== 1) return n;
    const k = kids(n);
    let last = null;
    for (let i = k.length - 1; i >= 0; i--) if (visitable(k[i], reject)) { last = k[i]; break; }
    if (!last) return n;
    n = last;
  }
}

/** Previous node in document order. */
export function prevNode(node, root, reject) {
  if (node === root) return null;
  for (let s = sibling(node, -1); s; s = sibling(s, -1)) {
    if (s.nodeType === 3) return s;
    if (s.nodeType === 1 && !reject(s)) return deepLast(s, reject);
  }
  const p = parentFlat(node);
  return p && p !== root ? p : null;
}

// ---- what is never read

const SKIP_TAGS = new Set([
  'script', 'style', 'noscript', 'template', 'head', 'title', 'meta', 'link', 'base',
  'textarea', 'input', 'select', 'option', 'optgroup', 'button', 'datalist', 'progress', 'meter',
  'svg', 'canvas', 'video', 'audio', 'iframe', 'frame', 'object', 'embed', 'map', 'area',
  'rt', 'rp', 'math',
]);
const CHROME_TAGS = new Set(['nav', 'aside', 'footer']);
const CHROME_ROLES = new Set([
  'navigation', 'banner', 'contentinfo', 'complementary', 'search', 'menu', 'menubar', 'toolbar',
  'tablist', 'dialog', 'alertdialog', 'tooltip', 'status', 'alert',
]);

function isReferenceMark(el) {
  const text = el.textContent;
  if (text.length > 30) return false;
  return /^\s*\[[^\]]{1,24}\]\s*$/.test(text) || (text.trim().length <= 4 && !!el.querySelector('a[href^="#"]'));
}

/**
 * Builds the "skip this subtree" test.
 * `semantic`: also skip page furniture (navigation, sidebars, footers, floating overlays).
 * `readCode`: read code blocks instead of skipping them.
 */
export function makeReject({ semantic, readCode }) {
  return function reject(el) {
    const tag = el.localName;
    if (SKIP_TAGS.has(tag) || el.id === BAR_HOST_ID) return true;
    if (el.hidden || el.getAttribute('aria-hidden') === 'true') return true;
    if (tag === 'pre' && !readCode) return true;
    if (tag === 'sup' && isReferenceMark(el)) return true;
    if (el.classList.contains('mw-editsection')) return true;
    const parent = el.parentElement;
    if (parent && parent.localName === 'details' && !parent.open && tag !== 'summary') return true;

    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility !== 'visible' || cs.contentVisibility === 'hidden') return true;
    if (cs.opacity === '0') return true;
    // The usual "visually hidden, for screen readers only" recipe.
    if (cs.position === 'absolute' && cs.overflow !== 'visible' && (parseFloat(cs.width) <= 1 || parseFloat(cs.height) <= 1)) return true;
    if (tag === 'code' && !readCode && cs.display === 'block') return true;

    if (semantic) {
      if (CHROME_TAGS.has(tag)) return true;
      if (tag === 'header' && !el.closest('article, main, section, [role="main"]')) return true;
      const role = el.getAttribute('role');
      if (role && CHROME_ROLES.has(role)) return true;
      if (cs.position === 'fixed') {
        // Floating furniture (banners, chat bubbles, cookie bars) — but not a fixed element that
        // fills the window, which is how some sites lay out the whole page.
        const r = el.getBoundingClientRect();
        if (r.height < window.innerHeight * 0.6 || r.width < window.innerWidth * 0.6) return true;
      }
    }
    return false;
  };
}

/** True when no ancestor of `node` is rejected, i.e. a walk could arrive at it. */
export function isReachable(node, root, reject) {
  for (let p = parentFlat(node); p && p.nodeType === 1; p = parentFlat(p)) {
    if (reject(p)) return false;
    if (p === root) return true;
  }
  return false;
}
