// Service worker: entry points (toolbar button, shortcuts, context menu), the offscreen document's
// lifecycle, the header rule the speech service needs, and message routing between the page that
// is being read and the engine. It keeps no state in memory that it can't rebuild.
import { edgeUserAgent, TEST_BUILD, TTS_HOST } from '../shared/constants.js';
import { t } from '../shared/i18n.js';
import { unavailableText, whyUnavailable } from '../shared/unavailable.js';
import { getVoices } from './voices.js';

// ---- the speech service only talks to clients whose User-Agent says "Edge"

const UA_RULE_ID = 1;
const uaRuleReady = chrome.declarativeNetRequest.updateSessionRules({
  removeRuleIds: [UA_RULE_ID],
  addRules: [{
    id: UA_RULE_ID,
    priority: 1,
    action: { type: 'modifyHeaders', requestHeaders: [{ header: 'User-Agent', operation: 'set', value: edgeUserAgent(navigator.userAgent) }] },
    // Only requests made by the extension itself (not by web pages in tabs).
    condition: { requestDomains: [TTS_HOST], resourceTypes: ['websocket', 'xmlhttprequest'], tabIds: [chrome.tabs.TAB_ID_NONE] },
  }],
}).catch((err) => console.error('[read-aloud] could not install the User-Agent rule', err));

// ---- offscreen document (plays the audio)

let creating = null;
async function ensureOffscreen() {
  if (await chrome.offscreen.hasDocument()) return;
  creating ??= chrome.offscreen.createDocument({
    url: 'offscreen.html',
    reasons: ['AUDIO_PLAYBACK'],
    justification: 'Plays the synthesized speech for Read Aloud.',
  }).finally(() => { creating = null; });
  await creating;
}

async function toEngine(msg) {
  await uaRuleReady;
  await ensureOffscreen();
  return chrome.runtime.sendMessage({ ...msg, to: 'engine' });
}

// ---- which tab/frame is being read (survives service worker restarts)

const getActive = async () => (await chrome.storage.session.get('active')).active ?? null;

async function setActive(active) {
  const prev = await getActive();
  if (active) await chrome.storage.session.set({ active });
  else await chrome.storage.session.remove('active');
  if (prev && prev.tabId !== active?.tabId) chrome.action.setBadgeText({ tabId: prev.tabId, text: '' }).catch(() => {});
  if (active) {
    chrome.action.setBadgeBackgroundColor({ color: '#1677e0' }).catch(() => {});
    chrome.action.setBadgeText({ tabId: active.tabId, text: '♪' }).catch(() => {});
  }
}

async function stopEngine() {
  const active = await getActive();
  await setActive(null);
  if (active && (await chrome.offscreen.hasDocument())) {
    chrome.runtime.sendMessage({ to: 'engine', type: 'stop', gen: active.gen }).catch(() => {});
  }
}

const sendToFrame = (tabId, frameId, msg) => chrome.tabs.sendMessage(tabId, msg, { frameId });

// ---- starting from the toolbar button, a shortcut or the context menu

/**
 * Loads the content script into the frames that are about to need it and don't have it: pages
 * only carry a tiny stub until reading is asked for (and pages that were open before the
 * extension was installed or updated carry nothing that works).
 * @returns {Promise<boolean>} false when the page is closed to extensions
 */
async function ensureContent(tabId, frameIds = [0]) {
  for (const frameId of new Set(frameIds)) {
    try {
      await sendToFrame(tabId, frameId, { type: 'ping' });
      continue;
    } catch { /* not there yet */ }
    try {
      const target = { tabId, frameIds: [frameId] };
      await chrome.scripting.insertCSS({ target, files: ['content.css'] });
      await chrome.scripting.executeScript({ target, files: ['content.js'] });
    } catch {
      // chrome:// pages, the Web Store, the built-in PDF viewer… (or an inner frame that has just gone)
      if (frameId === 0) return false;
    }
  }
  return true;
}

/** The frame holding the user's selection, or the top frame. */
async function pickFrame(tabId) {
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      func: () => {
        const sel = getSelection();
        return { selected: !!sel && !sel.isCollapsed && sel.toString().trim().length > 0, focused: document.hasFocus() };
      },
    });
    const withSelection = results.filter((r) => r.result?.selected);
    return (withSelection.find((r) => r.result.focused) ?? withSelection[0])?.frameId ?? 0;
  } catch {
    return 0;
  }
}

/** Says that this page can't be read, and why: a badge, the button's tooltip, and a popup under the button. */
async function showUnavailable(tab) {
  const tabId = tab.id, why = whyUnavailable(tab.url);
  await chrome.action.setBadgeBackgroundColor({ tabId, color: '#c62828' }).catch(() => {});
  await chrome.action.setBadgeText({ tabId, text: '✕' }).catch(() => {});
  setTimeout(() => chrome.action.setBadgeText({ tabId, text: '' }).catch(() => {}), 2500);
  // (Chrome forgets a tab's own title when the tab goes to another page.)
  chrome.action.setTitle({ tabId, title: t('unavailableTitle', unavailableText(why)) }).catch(() => {});
  try {
    await chrome.action.setPopup({ tabId, popup: `unavailable.html?why=${why}` });
    await chrome.action.openPopup();
  } catch {
    // Older Chrome, or no focused window: the badge and the tooltip have to do.
  } finally {
    // With a popup set, clicks would no longer reach onClicked.
    chrome.action.setPopup({ tabId, popup: '' }).catch(() => {});
  }
}

async function start(tab, mode, frameId) {
  if (!tab?.id) return;
  const target = frameId ?? (await pickFrame(tab.id));
  // (the toolbar is always shown by the top frame, whichever frame does the reading)
  if (!(await ensureContent(tab.id, [0, target]))) return showUnavailable(tab);
  try {
    await sendToFrame(tab.id, target, { type: 'cmd', cmd: 'start', mode });
  } catch {
    await sendToFrame(tab.id, 0, { type: 'cmd', cmd: 'start', mode }).catch(() => showUnavailable(tab));
  }
}

async function toggle(tab) {
  if (!tab?.id) return;
  const active = await getActive();
  if (active?.tabId === tab.id) {
    try {
      await sendToFrame(tab.id, active.frameId, { type: 'cmd', cmd: 'stop' });
      return;
    } catch {
      await stopEngine(); // the page that was being read is gone
    }
  }
  await start(tab, 'auto');
}

/** Forwards a control command (pause, next, prev, next-sentence, prev-sentence) to whichever frame is reading. */
async function control(cmd) {
  const active = await getActive();
  if (active) sendToFrame(active.tabId, active.frameId, { type: 'cmd', cmd }).catch(() => {});
}

chrome.action.onClicked.addListener((tab) => { toggle(tab); });

// ---- keyboard shortcuts, as the user has them set up

const getShortcuts = async () => Object.fromEntries((await chrome.commands.getAll()).map((c) => [c.name, c.shortcut || '']));

getShortcuts().then((keys) => chrome.action.setTitle({ title: keys.toggle ? t('actionTitleWithKey', keys.toggle) : t('actionTitle') })).catch(() => {});

chrome.commands.onCommand.addListener(async (command, tab) => {
  if (command === 'toggle') {
    tab ??= (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0];
    toggle(tab);
  } else {
    control(command);
  }
});

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({ id: 'read-selection', title: t('menuSelection'), contexts: ['selection'] });
    chrome.contextMenus.create({ id: 'read-from-here', title: t('menuFromHere'), contexts: ['page', 'frame', 'selection', 'link', 'image'] });
  });
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId === 'read-selection') start(tab, 'selection', info.frameId ?? 0);
  else if (info.menuItemId === 'read-from-here') start(tab, 'point', info.frameId ?? 0);
});

// ---- messages

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  const reply = (promise) => {
    promise.then(sendResponse, (err) => sendResponse({ error: String(err?.message ?? err) }));
    return true;
  };

  // Engine -> page (only the extension's own pages may ask for a relay)
  if (msg?.to === 'tab') {
    if (sender.tab) return undefined;
    return reply(sendToFrame(msg.tabId, msg.frameId, msg.msg).catch(() => ({ error: 'gone' })));
  }
  if (msg?.to !== 'sw' || !sender.tab) return undefined;
  const tabId = sender.tab.id, frameId = sender.frameId ?? 0;

  switch (msg.type) {
    // A page starts (or restarts) reading: it becomes the one active session.
    case 'play':
      return reply((async () => {
        const prev = await getActive();
        if (prev && (prev.tabId !== tabId || prev.frameId !== frameId)) {
          sendToFrame(prev.tabId, prev.frameId, { type: 'superseded', gen: prev.gen }).catch(() => {});
        }
        await setActive({ tabId, frameId, gen: msg.gen });
        return toEngine({ ...msg, tabId, frameId });
      })());
    // pause / resume / rate / ping for the current session
    case 'ctl':
      return reply((async () => {
        const active = await getActive();
        if (!active || active.gen !== msg.gen) return { alive: false };
        return toEngine({ ...msg, type: msg.action });
      })());
    case 'stopped':
      return reply((async () => {
        const active = await getActive();
        if (active && active.tabId === tabId && active.frameId === frameId && (!msg.gen || active.gen === msg.gen)) await stopEngine();
        return {};
      })());
    // Reading reached the end: the toolbar stays for a moment, but nothing is playing any more.
    case 'ended':
      return reply((async () => {
        const active = await getActive();
        if (active && active.tabId === tabId && active.gen === msg.gen) await chrome.action.setBadgeText({ tabId, text: '' }).catch(() => {});
        return {};
      })());
    case 'voices':
      return reply(getVoices());
    case 'shortcuts':
      return reply(getShortcuts());
    case 'openOptions':
      return reply(chrome.runtime.openOptionsPage().then(() => ({})));
    // Toolbar (top frame) <-> reader (possibly an inner frame) of the same tab
    case 'toFrame':
      return reply(sendToFrame(tabId, msg.frameId, msg.msg).catch(() => ({ error: 'gone' })));
    case 'toReader':
      return reply((async () => {
        const active = await getActive();
        if (!active || active.tabId !== tabId) return { error: 'inactive' };
        return sendToFrame(tabId, active.frameId, msg.msg).catch(() => ({ error: 'gone' }));
      })());
    default:
      return undefined;
  }
});

// ---- the page went away

chrome.tabs.onRemoved.addListener(async (tabId) => {
  if ((await getActive())?.tabId === tabId) stopEngine();
});

chrome.tabs.onUpdated.addListener(async (tabId, change) => {
  if (change.status !== 'loading') return;
  const active = await getActive();
  if (active?.tabId !== tabId) return;
  // A navigation started. If the reader is no longer there (or is a fresh page), stop the audio.
  const alive = await sendToFrame(tabId, active.frameId, { type: 'alive', gen: active.gen }).then((r) => r?.alive === true, () => false);
  if (!alive && (await getActive())?.gen === active.gen) stopEngine();
});

// Handle for the end-to-end tests.
if (TEST_BUILD) globalThis.__sw = { start, ensureContent };
