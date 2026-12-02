// Entry point of the offscreen document: the only place where audio is fetched and played.
import { Engine } from './engine.js';

const engine = new Engine(document.getElementById('audio'), (msg) => chrome.runtime.sendMessage(msg));

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.to !== 'engine') return undefined;
  engine.handle(msg).then(sendResponse, (err) => sendResponse({ alive: false, error: String(err?.message ?? err) }));
  return true;
});

// Handle for the end-to-end tests.
globalThis.__engine = engine;
