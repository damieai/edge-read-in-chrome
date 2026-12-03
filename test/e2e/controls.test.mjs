// End-to-end tests for everything around the reading itself: timing accuracy, the ways of
// controlling it from outside the page, page layouts that are easy to get wrong, and cleanup.
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { session, sleep, until } from './helpers.mjs';

const t = session();
after(() => t.close());

const tabOf = (p) => t.sw(async (url) => (await chrome.tabs.query({})).find((x) => x.url === url), p.page.url());

test('the highlight clock stays within a tenth of a second of the real audio clock', () => t.withPage('article.html', async (p) => {
  /** Largest gap between where the page thinks the playhead is and where the audio element really is. */
  const drift = async (samples = 8) => {
    let worst = 0;
    for (let i = 0; i < samples; i++) {
      await sleep(330);
      const [audio, pos] = await Promise.all([t.audio(), p.content('__eraTest.reader.position()')]);
      worst = Math.max(worst, Math.abs(audio.time - pos));
    }
    return worst;
  };
  await p.start();
  await p.reading();
  assert.ok((await drift()) < 0.1, 'in sync at normal speed');

  await p.content('__eraTest.reader.setRate(1.7, true)');
  await until(async () => Math.abs((await t.audio()).rate - 1.7) < 0.01, { message: 'speed change' });
  assert.ok((await drift()) < 0.12, 'in sync while the player compensates for a speed change');

  await p.click('play');
  await until(async () => (await t.audio()).paused, { message: 'pause' });
  await p.click('play');
  await p.playing();
  assert.ok((await drift()) < 0.1, 'in sync after pause and resume');

  // the highlighted word is the one the service timed for this moment (or, between two frames
  // of the page, still the one before it)
  const check = await p.content(`(() => {
    const r = __eraTest.reader, pos = r.position();
    const seg = r.segs.findLast((g) => g.base <= pos), text = r.plan.chunk(seg.index).text;
    const i = seg.words.findLastIndex((w) => w[2] <= pos - seg.base);
    return {
      timed: [seg.words[i], seg.words[i - 1]].filter(Boolean).map((w) => text.slice(w[0], w[1])),
      shown: [...(CSS.highlights.get('era-word') ?? [])].map((x) => x.toString()).join(''),
    };
  })()`);
  assert.ok(check.timed.includes(check.shown), JSON.stringify(check));
  await p.content('__eraTest.reader.setRate(1, true)');
}));

test('keyboard shortcuts, media keys and the context menu all reach the reader', () => t.withPage('article.html', async (p) => {
  const tab = await tabOf(p);
  // context menu -> "read aloud from here" (no click position recorded: falls back to the page start)
  await t.sw((tab) => chrome.contextMenus.onClicked.dispatch({ menuItemId: 'read-from-here', frameId: 0 }, tab), tab);
  await p.reading();

  await t.sw(() => chrome.commands.onCommand.dispatch('pause'));
  await until(async () => (await p.state()).state === 'paused', { message: 'the pause shortcut' });
  await t.sw(() => chrome.commands.onCommand.dispatch('pause'));
  await p.playing();
  await t.sw(() => chrome.commands.onCommand.dispatch('next'));
  await until(async () => (await p.highlights()).wordIn === 'p1', { message: 'the next-paragraph shortcut' });

  // a hardware media key arrives in the audio document and is forwarded to the page
  const mediaKey = async (action) => (await t.offscreen()).evaluate((action) => {
    const s = __engine.s;
    return __engine.send({ to: 'tab', tabId: s.tabId, frameId: s.frameId, msg: { type: 'media', action, gen: s.gen } });
  }, action);
  await mediaKey('nexttrack');
  await until(async () => (await p.highlights()).wordIn === 'p2', { message: 'the next-track media key' });
  await mediaKey('pause');
  await until(async () => (await t.audio()).paused, { message: 'the pause media key' });
  await mediaKey('play');
  await p.playing();

  await t.sw((tab) => chrome.commands.onCommand.dispatch('toggle', tab), tab);
  await until(async () => (await p.state()).active === false, { message: 'the toggle shortcut to stop reading' });

  // context menu -> "read aloud selection"
  await p.page.evaluate(() => {
    const r = document.createRange();
    r.selectNodeContents(document.getElementById('li2'));
    getSelection().removeAllRanges(); getSelection().addRange(r);
  });
  await t.sw((tab) => chrome.contextMenus.onClicked.dispatch({ menuItemId: 'read-selection', frameId: 0 }, tab), tab);
  await p.playing();
  assert.deepEqual(await p.chunks(), ['第二项']);
}));

test('after the end, play reads the same thing again', () => t.withPage('article.html', async (p) => {
  await p.page.evaluate(() => {
    const r = document.createRange();
    r.selectNodeContents(document.getElementById('li1'));
    getSelection().removeAllRanges(); getSelection().addRange(r);
  });
  await p.start('selection');
  await until(async () => (await p.state()).state === 'ended', { message: 'the end', timeout: 20000 });
  await p.click('play');
  await p.reading();
  assert.deepEqual(await p.chunks(), ['第一项']);
  await until(async () => (await p.state()).state === 'ended', { message: 'the end again', timeout: 20000 });
}));

test('the speed panel: slider, presets and reset', () => t.withPage('article.html', async (p) => {
  await p.start();
  await p.reading();
  await p.click('rate');
  assert.equal(await p.bar('b.el.panel.hidden'), false);
  await p.bar('b.rateChips.find((c) => c.dataset.rate === "1.5").click()');
  await until(async () => (await t.audio()).session.targetRate === 1.5, { message: 'the preset to apply' });
  assert.equal(await p.bar('b.el.rateLabel.textContent'), '1.5×');
  assert.equal(await p.bar('b.rateSlider.value'), '1.5');
  // dragging the slider previews instantly, releasing it commits
  await p.bar('(b.rateSlider.value = "0.8", b.rateSlider.dispatchEvent(new Event("input", { bubbles: true })))');
  await until(async () => Math.abs((await t.audio()).rate * (await t.audio()).session.segs[0].rate - 0.8) < 0.02, { message: 'the slider to take effect while dragging' });
  await p.bar('b.rateSlider.dispatchEvent(new Event("change", { bubbles: true }))');
  await until(async () => (await p.content('chrome.storage.local.get("settings")')).settings?.rate === 0.8, { message: 'the speed to be saved' });
  await p.bar('b.rateValue.click()');
  await until(async () => (await t.audio()).session.targetRate === 1, { message: 'reset to 1.0' });
  assert.equal(await p.bar('b.el.rateLabel.textContent'), '1.0×');
  await p.page.keyboard.press('Escape');
}));

test('the toolbar can be dragged and remembers where it was put', () => t.withPage('article.html', async (p) => {
  await p.start();
  await p.playing();
  const rect = () => p.bar('(() => { const r = b.el.grip.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()');
  const from = await rect();
  await p.page.mouse.move(from.x, from.y);
  await p.page.mouse.down();
  await p.page.mouse.move(from.x + 120, from.y + 200, { steps: 6 });
  await p.page.mouse.up();
  const to = await rect();
  assert.ok(Math.abs(to.x - from.x - 120) < 3 && Math.abs(to.y - from.y - 200) < 3, `moved with the pointer: ${JSON.stringify([from, to])}`);
  const saved = await until(async () => (await p.content('chrome.storage.local.get("settings")')).settings?.barPos, { message: 'the position to be saved' });
  assert.ok(saved.top > 150);
  assert.equal((await p.state()).state, 'playing', 'dragging does not press any button');

  await p.click('close');
  await p.start();
  await p.playing();
  await until(async () => Math.abs((await rect()).y - to.y) < 3, { message: 'the toolbar to reappear where it was left' });
  await p.content('chrome.storage.local.remove("settings")');
}));

test('app-style layout: the article is read (not the listing or the cookie bar) and its scroll container follows', () => t.withPage('layout.html', async (p) => {
  await p.start();
  await p.playing();
  const text = (await p.chunks()).join(' ');
  assert.ok(text.startsWith('Project overview. This project lets you listen'), `starts with the article: ${text.slice(0, 40)}`);
  assert.ok(!text.includes('folder') && !text.includes('cookies to improve'), 'listing and floating notice are skipped');
  assert.ok(text.endsWith('for it to come into view.'));

  // jump to the paragraph before the gap, then let reading run into the far one
  await p.reading();
  await p.click('next');
  await until(async () => (await p.highlights()).wordIn === 'r1', { message: 'r1' });
  await p.click('next');
  await until(async () => (await p.highlights()).wordIn === 'r2', { message: 'r2' });
  await p.content('__eraTest.reader.setRate(2, true)');
  await until(async () => (await p.highlights()).wordIn === 'r3', { message: 'reading to reach the far paragraph', timeout: 30000 });
  await until(() => p.page.evaluate(() => { const r = document.getElementById('r3').getBoundingClientRect(); return document.getElementById('app').scrollTop > 500 && r.top >= 0 && r.bottom <= innerHeight; }), { message: 'the inner container to scroll' });
  await p.content('__eraTest.reader.setRate(1, true)');
}));

test('a second copy of the content script replaces the first instead of doubling up', () => t.withPage('article.html', async (p) => {
  await p.start();
  await p.reading();
  // What the service worker does for a tab that no longer answers (e.g. after the extension was updated).
  await t.sw(async (url) => {
    const tab = (await chrome.tabs.query({})).find((x) => x.url === url);
    await chrome.scripting.executeScript({ target: { tabId: tab.id, allFrames: true }, files: ['content.js'] });
  }, p.page.url());
  await until(async () => (await t.audio()).session === null, { message: 'the replaced copy to stop its reading' });
  assert.equal(await p.page.evaluate(() => document.querySelectorAll('#era-read-aloud-host').length), 0);
  assert.equal(await p.page.evaluate(() => CSS.highlights.size), 0);

  await p.start();
  await p.reading();
  assert.equal(await p.page.evaluate(() => document.querySelectorAll('#era-read-aloud-host').length), 1, 'exactly one toolbar');
  await p.click('next');
  await until(async () => (await p.highlights()).wordIn === 'p1', { message: 'the new copy to respond to its toolbar' });
}));

test('reloading the page stops the audio', () => t.withPage('article.html', async (p) => {
  await p.start();
  await p.reading();
  await p.page.reload({ waitUntil: 'load' });
  await until(async () => (await t.audio()).session === null, { message: 'audio to stop on reload' });
  assert.equal(await t.sw(() => chrome.storage.session.get('active').then((v) => !!v.active)), false);
  assert.equal(await p.content('typeof __eraTest'), 'undefined', 'the fresh page carries the stub only');
  assert.equal(await p.page.evaluate(() => !!document.getElementById('era-read-aloud-host')), false);
}));

test('on a page extensions cannot touch, the button shows that reading is unavailable', async () => {
  const page = await t.newPage();
  try {
    await page.goto('chrome://version');
    await page.bringToFront();
    const tabId = await t.sw(async () => (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0].id);
    await t.sw(async (tabId) => chrome.action.onClicked.dispatch(await chrome.tabs.get(tabId)), tabId);
    await until(() => t.sw((tabId) => chrome.action.getBadgeText({ tabId }).then((x) => x === '✕'), tabId), { message: 'the unavailable badge' });
    assert.equal((await t.audio())?.session ?? null, null);
    assert.match(await t.sw((tabId) => chrome.action.getTitle({ tabId }), tabId), /无法朗读：浏览器的内部页面/, 'the tooltip says why');
    // a popup under the button says the same
    await (await t.browser()).waitForTarget((x) => x.url().includes('/unavailable.html?why=internal'), { timeout: 5000 });
    await until(() => t.sw((tabId) => chrome.action.getPopup({ tabId }).then((x) => x === ''), tabId), { message: 'the next click to reach the extension again' });
    await page.goto(`chrome-extension://${await t.sw(() => chrome.runtime.id)}/unavailable.html?why=internal`);
    assert.deepEqual(await page.evaluate(() => [document.querySelector('h1').textContent, document.getElementById('why').textContent]), ['这个页面无法朗读', '浏览器的内部页面不允许扩展访问。']);
  } finally {
    await page.close();
  }
});

test('a PDF gets a toolbar that says PDFs can not be read, and leaves again', () => t.withPage('sample.pdf', async (p) => {
  await p.start();
  await until(async () => /PDF 读不了/.test(await p.bar('b.visible && !b.el.note.hidden ? b.el.noteText.textContent : ""')), { message: 'the notice about PDFs' });
  assert.equal((await t.audio())?.session ?? null, null, 'nothing is played');
  await until(() => p.page.evaluate(() => !document.getElementById('era-read-aloud-host')), { message: 'the toolbar to leave', timeout: 10000 });
}));
