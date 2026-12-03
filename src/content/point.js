// Text positions under the pointer, and the place the context menu was last opened at.
//
// That place has to be noted the moment the menu opens, on every page, long before anyone asks
// for "read aloud from here" — so this is all the always-present content script (stub.js) does.
// The rest of the extension's page code is only loaded into a page when reading starts there.
const KEY = '__eraPoint'; // on the global of the extension's world in this frame, shared by both scripts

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

/** Starts noting where the context menu is opened (once per frame, however often it is asked for). */
export function watchContextMenu() {
  if (globalThis[KEY]) return;
  const state = { point: null };
  globalThis[KEY] = state;
  document.addEventListener('contextmenu', (ev) => {
    const pos = caretAt(ev.clientX, ev.clientY);
    const near = caretIsNear(pos, ev.clientY);
    state.point = { node: near ? pos.node : ev.target, offset: near ? pos.offset : 0, near, target: ev.target, at: Date.now() };
  }, true);
}

/**
 * Where the context menu was last opened, unless that was too long ago.
 * @returns {{ node: Node, offset: number, near: boolean, target: Element, at: number } | null}
 */
export function lastPoint(maxAgeMs = 300000) {
  const point = globalThis[KEY]?.point;
  return point && Date.now() - point.at < maxAgeMs ? point : null;
}
