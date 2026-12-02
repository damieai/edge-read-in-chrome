// Content script entry: one per frame. Wires the reader of this frame to the toolbar (which
// always lives in the top frame) and to the commands coming from the service worker.
import { BAR_HOST_ID } from '../shared/constants.js';
import { Bar, expectedInsets } from './bar/bar.js';
import { caretAt, caretIsNear, Reader } from './reader.js';

function boot() {
  const isTop = window.top === window;
  const send = (msg) => chrome.runtime.sendMessage({ ...msg, to: 'sw' }).catch(() => undefined);
  const toTopFrame = (msg) => send({ type: 'toFrame', frameId: 0, msg });

  // The toolbar is shown by the top frame. `remote` is true while it serves a reader in an inner frame.
  let bar = null, remote = false;
  const getBar = () => bar ??= new Bar((action, payload) => {
    if (remote && !reader.active) send({ type: 'toReader', msg: { type: 'bar.action', action, payload } });
    else reader.action(action, payload);
  });

  const ui = isTop
    ? {
        show() { remote = false; getBar().show(); },
        hide() { if (!remote) bar?.hide(); },
        update(patch) { if (!remote) getBar().update(patch); },
        // (before the toolbar is up, where it will appear: at its remembered position)
        insets(barPos) { return bar?.visible ? bar.insets() : expectedInsets(barPos, window.innerHeight); },
      }
    : {
        show() { toTopFrame({ type: 'bar.show' }); },
        hide() { toTopFrame({ type: 'bar.hide' }); },
        update(patch) { toTopFrame({ type: 'bar.update', patch }); },
        // The toolbar is in another document; where it overlaps this frame is unknown.
        insets() { return { top: 16, bottom: 0 }; },
      };

  const reader = new Reader(ui);
  // Handle for the end-to-end tests (this global is only visible to the extension's own scripts).
  globalThis.__eraTest = { reader, bar: getBar };

  // Remember where the context menu was opened, for "read aloud from here".
  let point = null;
  const onContextMenu = (ev) => {
    const pos = caretAt(ev.clientX, ev.clientY);
    const near = caretIsNear(pos, ev.clientY);
    point = { node: near ? pos.node : ev.target, offset: near ? pos.offset : 0, near, target: ev.target, at: Date.now() };
  };
  document.addEventListener('contextmenu', onContextMenu, true);

  // Alt+click while reading: continue from the sentence under the pointer.
  const onClick = (ev) => {
    if (!reader.active || !ev.altKey || ev.button !== 0) return;
    if (ev.composedPath().some((n) => n.id === BAR_HOST_ID)) return;
    const pos = caretAt(ev.clientX, ev.clientY);
    if (!caretIsNear(pos, ev.clientY)) return;
    ev.preventDefault();
    ev.stopImmediatePropagation();
    reader.jumpTo(pos.node, pos.offset);
  };
  window.addEventListener('click', onClick, true);

  const onPageHide = () => reader.stop();
  window.addEventListener('pagehide', onPageHide);

  const onMessage = (msg, _sender, sendResponse) => {
    switch (msg?.type) {
      case 'ping':
        sendResponse({ ok: true });
        return;
      case 'cmd':
        if (msg.cmd === 'start') reader.start(msg.mode ?? 'auto', point && Date.now() - point.at < 300000 ? point : null);
        else if (msg.cmd === 'stop') reader.stop();
        else if (msg.cmd === 'pause') reader.toggle();
        else if (msg.cmd === 'next') reader.next();
        else if (msg.cmd === 'prev') reader.prev();
        else if (msg.cmd === 'next-sentence') reader.nextSentence();
        else if (msg.cmd === 'prev-sentence') reader.prevSentence();
        sendResponse({ ok: true });
        return;
      case 'alive':
        sendResponse({ alive: reader.active && reader.gen === msg.gen });
        return;
      case 'superseded':
        if (reader.gen === msg.gen) reader.stop(false);
        sendResponse({});
        return;
      // An inner frame's reader drives the toolbar in this (top) frame…
      case 'bar.show':
        // (a reader of this frame that is still running is about to be told it was superseded)
        if (isTop) { remote = true; getBar().show(); }
        sendResponse({});
        return;
      case 'bar.hide':
        if (isTop && remote && !reader.active) { remote = false; bar?.hide(); }
        sendResponse({});
        return;
      case 'bar.update':
        if (isTop && remote && !reader.active) getBar().update(msg.patch);
        sendResponse({});
        return;
      // …and the toolbar's buttons reach back to that reader.
      case 'bar.action':
        reader.action(msg.action, msg.payload);
        sendResponse({});
        return;
      default: {
        const response = reader.handle(msg);
        if (response !== undefined) sendResponse(response);
      }
    }
  };
  chrome.runtime.onMessage.addListener(onMessage);

  /** Takes this instance out of the page completely. */
  return function dispose() {
    reader.destroy();
    bar?.hide();
    document.removeEventListener('contextmenu', onContextMenu, true);
    window.removeEventListener('click', onClick, true);
    window.removeEventListener('pagehide', onPageHide);
    try { chrome.runtime.onMessage.removeListener(onMessage); } catch { /* its extension context is gone */ }
  };
}

// The script can arrive more than once: the service worker injects it again when a tab doesn't
// answer, which is what happens to tabs that were open while the extension was reloaded or
// updated (their old copy is dead). The newest copy always replaces the previous one.
if (document.documentElement) {
  try { globalThis.__eraReadAloud?.dispose(); } catch { /* nothing usable left of the old copy */ }
  globalThis.__eraReadAloud = { dispose: boot() };
}
