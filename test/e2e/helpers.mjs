// Shared plumbing for the end-to-end tests: a Chrome for Testing instance with the built
// extension loaded, a local server for the fixture pages, and ways to look inside the three
// places the extension runs (service worker, offscreen document, content script world).
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const dist = path.join(root, 'dist');
const fixtures = path.join(root, 'test/fixtures');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css' };

let pageCount = 0;

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function until(fn, { timeout = 15000, interval = 100, message = 'condition' } = {}) {
  const deadline = Date.now() + timeout;
  let last;
  for (;;) {
    try { last = await fn(); } catch (err) { last = undefined; if (Date.now() > deadline) throw err; }
    if (last) return last;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${message}`);
    await sleep(interval);
  }
}

export async function launch() {
  const server = http.createServer(async (req, res) => {
    try {
      const file = path.join(fixtures, path.normalize(new URL(req.url, 'http://x').pathname));
      if (!file.startsWith(fixtures)) throw new Error('outside');
      const body = await readFile(file);
      res.writeHead(200, { 'content-type': TYPES[path.extname(file)] ?? 'application/octet-stream' });
      res.end(body);
    } catch {
      res.writeHead(404).end('not found');
    }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;

  // ERA_CHROME_LIBS: extra shared-library directory for machines where Chrome's system
  // dependencies (libnss3 etc.) are not installed globally.
  const env = { ...process.env, LD_LIBRARY_PATH: [process.env.ERA_CHROME_LIBS, process.env.LD_LIBRARY_PATH].filter(Boolean).join(':') };
  const browser = await puppeteer.launch({
    headless: true, pipe: true, enableExtensions: [dist], env,
    args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required', '--window-size=1100,800'],
    defaultViewport: { width: 1100, height: 800 },
  });

  const worker = async () => {
    const target = await browser.waitForTarget((t) => t.type() === 'service_worker' && t.url().endsWith('service-worker.js'), { timeout: 15000 });
    return target.worker();
  };
  /** Runs a function in the service worker (re-attaching if it was restarted). */
  const sw = async (fn, ...args) => (await worker()).evaluate(fn, ...args);

  /** The offscreen document as a page, or null when it doesn't exist. */
  const offscreen = async () => {
    const target = browser.targets().find((t) => t.url().endsWith('/offscreen.html'));
    return target ? target.asPage() : null;
  };
  /** Snapshot of the audio element and engine session. */
  const audio = async () => {
    const page = await offscreen();
    if (!page) return null;
    return page.evaluate(() => {
      const a = document.getElementById('audio');
      const s = globalThis.__engine.s;
      return {
        time: a.currentTime, paused: a.paused, rate: a.playbackRate, ended: a.ended, hasSrc: !!a.getAttribute('src'),
        session: s && { gen: s.gen, voice: s.voice, targetRate: s.targetRate, segs: s.segs.map((g) => ({ id: g.id, index: g.index, rate: g.rate, base: g.base, end: g.end, words: g.words.length })) },
      };
    });
  };

  const open = async (file) => {
    const page = await browser.newPage();
    const client = await page.createCDPSession();
    const contexts = [];
    client.on('Runtime.executionContextCreated', (e) => contexts.push(e.context));
    client.on('Runtime.executionContextDestroyed', (e) => {
      const i = contexts.findIndex((c) => c.id === e.executionContextId);
      if (i !== -1) contexts.splice(i, 1);
    });
    client.on('Runtime.executionContextsCleared', () => { contexts.length = 0; });
    await client.send('Runtime.enable');
    // A unique URL per page, so a tab can be found by its URL from the service worker.
    await page.goto(`${base}/${file}?page=${++pageCount}`, { waitUntil: 'load' });
    await page.bringToFront();

    /** Evaluates an expression in the content script's world of a frame (default: top frame). */
    const content = async (expression, frame = page.mainFrame()) => {
      const ctx = await until(() => contexts.findLast((c) => c.origin.startsWith('chrome-extension://') && c.auxData?.frameId === frame._id), { message: 'content script world' });
      const r = await client.send('Runtime.evaluate', { expression, contextId: ctx.id, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
      return r.result.value;
    };
    /** Sends a message to the content script the way the service worker does. */
    const command = (msg, frameId = 0) => sw(async (url, m, f) => {
      const tab = (await chrome.tabs.query({})).find((t) => t.url === url);
      return chrome.tabs.sendMessage(tab.id, m, { frameId: f });
    }, page.url(), msg, frameId);
    /** What is highlighted right now, read from the page's own world. */
    const highlights = (frame = page.mainFrame()) => frame.evaluate(() => {
      const read = (...names) => names.flatMap((n) => [...(CSS.highlights.get(n) ?? [])]).map((r) => r.toString()).join('');
      const first = [...(CSS.highlights.get('era-word') ?? []), ...(CSS.highlights.get('era-word-dark') ?? [])][0];
      const el = first?.startContainer.parentElement?.closest('[id]');
      return { word: read('era-word', 'era-word-dark'), sentence: read('era-sentence', 'era-sentence-dark'), wordIn: el?.id ?? null, wordOffset: first?.startOffset ?? null };
    });
    const state = () => content('({ active: __eraTest.reader.active, state: __eraTest.reader.state, lang: __eraTest.reader.lang, voice: __eraTest.reader.voice, gen: __eraTest.reader.gen, index: __eraTest.reader.cur?.index, char: __eraTest.reader.cur?.char })');
    const start = (mode = 'auto', frameId = 0) => command({ type: 'cmd', cmd: 'start', mode }, frameId);
    const playing = () => until(async () => (await state()).state === 'playing', { message: 'playback to start' });
    /** Waits until a word is highlighted and returns what is highlighted. */
    const reading = (frame) => until(async () => { const h = await highlights(frame); return h.word ? h : null; }, { message: 'a highlighted word' });
    /** The text of every chunk the current plan will send to the speech service. */
    const chunks = () => content('Array.from({ length: 60 }, (_, i) => __eraTest.reader.plan?.chunk(i)?.text).filter(Boolean)');
    /** Evaluates an expression with `b` bound to the toolbar. */
    const bar = (expr) => content(`(() => { const b = __eraTest.bar(); return ${expr}; })()`);
    const click = (name) => bar(`b.el.${name}.click()`);
    /** Viewport coordinates of the character at `offset` in the text of element `id`. */
    const pointIn = (id, offset) => page.evaluate((id, offset) => {
      const walker = document.createTreeWalker(document.getElementById(id), NodeFilter.SHOW_TEXT);
      let node, left = offset;
      while ((node = walker.nextNode())) { if (left < node.data.length) break; left -= node.data.length; }
      const r = document.createRange();
      r.setStart(node, left); r.setEnd(node, left + 1);
      const b = r.getBoundingClientRect();
      return { x: b.left + b.width / 2, y: b.top + b.height / 2 };
    }, id, offset);
    return { page, content, command, highlights, state, start, playing, reading, chunks, bar, click, pointIn };
  };

  /** Opens a fixture, runs the test body, and always stops reading and closes the tab afterwards. */
  const withPage = async (file, body) => {
    const p = await open(file);
    try {
      await body(p);
    } finally {
      if (!p.page.isClosed()) {
        await p.command({ type: 'cmd', cmd: 'stop' }).catch(() => {});
        await p.page.close();
      }
    }
  };

  const close = async () => {
    await browser.close();
    await new Promise((r) => server.close(r));
  };
  return { browser, base, sw, offscreen, audio, open, withPage, close };
}

/**
 * A browser session that is only launched when a test first needs it, so a run that filters
 * out every test of a file starts (and has to stop) nothing.
 */
export function session() {
  let launched = null;
  const get = () => (launched ??= launch());
  return {
    withPage: async (file, body) => (await get()).withPage(file, body),
    sw: async (fn, ...args) => (await get()).sw(fn, ...args),
    audio: async () => (await get()).audio(),
    offscreen: async () => (await get()).offscreen(),
    newPage: async () => (await get()).browser.newPage(),
    close: async () => { if (launched) await (await launched).close(); },
  };
}
