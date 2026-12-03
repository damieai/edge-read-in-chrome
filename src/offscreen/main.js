// Entry point of the offscreen document: the only place where audio is fetched and played.
import { TEST_BUILD } from '../shared/constants.js';
import { Engine } from './engine.js';

const engine = new Engine(document.getElementById('audio'), (msg) => chrome.runtime.sendMessage(msg));

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.to !== 'engine') return undefined;
  engine.handle(msg).then(sendResponse, (err) => sendResponse({ alive: false, error: String(err?.message ?? err) }));
  return true;
});

// Handle for the end-to-end tests.
if (TEST_BUILD) globalThis.__engine = engine;
