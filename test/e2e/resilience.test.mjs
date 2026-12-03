// End-to-end tests for what happens around the speech service: moving within audio that is
// already here, requests that fail and are repeated, a service that can't be reached at all —
// and that a page carries next to nothing of the extension until reading is asked for.
import assert from 'node:assert/strict';
import { after, beforeEach, test } from 'node:test';
import { session, sleep, until } from './helpers.mjs';

const t = session();
after(() => t.close());
beforeEach(async () => (await t.service()).reset());

const notice = (p) => p.bar('b.el.note.hidden ? "" : b.el.noteText.textContent');
const sentence = (p, start, message = `the sentence "${start}…"`, timeout = 15000) => until(async () => { const h = await p.highlights(); return h.sentence.startsWith(start) ? h : null; }, { message, timeout });
/** Waits until the engine has stopped asking for audio (it has all it wants ahead of the playhead). */
const settled = async (service) => {
  for (let seen = -1, since = Date.now(); ;) {
    if (service.requests.length !== seen) { seen = service.requests.length; since = Date.now(); }
    if (Date.now() - since > 600) return;
    await sleep(100);
  }
};
/** Notes every state the toolbar is told about from now on, to see what the listener was shown. */
const watchStates = (p) => p.content(`(() => {
  const r = __eraTest.reader, update = r.ui.update;
  r.seenStates = [];
  r.ui.update = (patch) => { if (patch.state) r.seenStates.push(patch.state); return update.call(r.ui, patch); };
})()`);

test('moving to a sentence whose audio is already here is immediate and asks the service for nothing', () => t.withPage('article.html', async (p) => {
  const service = await t.service();
  await p.start();
  await p.reading();
  await settled(service);
  const before = { requests: service.requests.length, gen: (await p.state()).gen };
  service.latency = 3000; // anything that did need the service would now be slow

  await p.click('fwd');
  await sentence(p, '微软的大声朗读', 'the next sentence, at once', 1000);
  await p.click('fwd');
  await sentence(p, '它会', 'the sentence after it', 1000);
  await p.click('back');
  await sentence(p, '微软的大声朗读', 'back again', 1000);
  await p.click('next');
  const h = await sentence(p, '第二段用来测试', 'the next paragraph', 1000);
  assert.equal(h.wordIn, 'p2');
  assert.equal((await p.state()).state, 'playing');

  // a jump while paused starts playing from the new place
  await p.click('play');
  await until(async () => (await t.audio()).paused, { message: 'pause' });
  await p.click('prev');
  await sentence(p, '微软的大声朗读', 'the paragraph before', 1000);
  await until(async () => !(await t.audio()).paused && (await p.state()).state === 'playing', { message: 'playback to go on' });

  assert.equal(service.requests.length, before.requests, 'no new request was made');
  assert.equal((await p.state()).gen, before.gen, 'the same engine session throughout');
}));

test('a jump to text that has no audio yet starts over from there', () => t.withPage('article.html', async (p) => {
  const service = await t.service();
  await p.page.evaluate(() => {
    const r = document.createRange();
    r.setStart(document.getElementById('p1').firstChild, 0);
    r.collapse(true);
    getSelection().removeAllRanges(); getSelection().addRange(r);
  });
  // (reading that begins in p1 never asked for the heading before it)
  await p.page.evaluate(() => getSelection().modify('extend', 'forward', 'word'));
  await p.start();
  await p.reading();
  await settled(service);
  const before = { requests: service.requests.length, gen: (await p.state()).gen };
  await p.click('prev');
  await p.click('prev');
  const h = await until(async () => { const v = await p.highlights(); return v.wordIn === 'title' ? v : null; }, { message: 'the heading' });
  assert.ok(h.sentence.startsWith('大声朗读功能测试'));
  assert.ok(service.requests.length > before.requests);
  assert.notEqual((await p.state()).gen, before.gen);
}));

test('a request for audio further ahead that fails is repeated by itself, and the listener notices nothing', () => t.withPage('article.html', async (p) => {
  const service = await t.service();
  // the first piece arrives; the next one fails three times in a row, which exhausts the quick retries
  service.faults.push('ok', 'drop', 'drop', 'drop');
  await p.start();
  await p.reading();
  await watchStates(p);
  await t.engine((e) => { e.retryDelays = [300]; });
  await until(async () => service.faults.length === 0 && (await t.audio()).session.failing, { message: 'the request to fail', timeout: 10000 });
  assert.equal((await p.state()).state, 'playing', 'what is buffered keeps playing');
  await until(async () => { const a = await t.audio(); return !a.session.failing && a.session.segs.some((g) => g.index === 1 && g.end !== null); }, { message: 'the piece to arrive after all', timeout: 10000 });
  assert.equal(await notice(p), '');
  assert.ok(!(await p.content('__eraTest.reader.seenStates')).includes('error'), 'no error was ever shown');
}));

test('audio that is cut off midway is continued from the last word that arrived', () => t.withPage('article.html', async (p) => {
  const service = await t.service();
  service.faults.push('cut');
  await p.page.evaluate(() => {
    const r = document.createRange();
    r.selectNodeContents(document.getElementById('p2'));
    getSelection().removeAllRanges(); getSelection().addRange(r);
  });
  await p.start('selection');
  await p.reading();
  await watchStates(p);
  await until(async () => (await p.state()).state === 'ended', { message: 'the selection to be read to its end', timeout: 30000 });
  const [first, rest] = service.requests.map((r) => r.text);
  assert.equal(service.requests.length, 2);
  assert.ok(first.endsWith(rest) && rest.length < first.length && rest.length > 3, `the second request is the rest of the first: "${rest}"`);
  assert.ok(!(await p.content('__eraTest.reader.seenStates')).includes('error'));
}));

test('when the speech service can not be reached the toolbar says so, and reading goes on by itself when it is back', () => t.withPage('article.html', async (p) => {
  const service = await t.service();
  service.down = true;
  await p.start();
  await until(async () => (await p.state()).state === 'error', { message: 'the error state', timeout: 20000 });
  assert.match(await notice(p), /^朗读中断：连不上语音服务。请先检查网络.*正在自动重试…$/, 'says in Chinese what is wrong, what to do, and that it keeps trying');
  assert.equal(await p.bar('b.el.retry.hidden'), false);
  await t.engine((e) => { e.retryDelays = [400]; });
  service.down = false;
  await p.playing();
  assert.ok((await p.reading()).word);
  assert.equal(await notice(p), '');
}));

test('after the engine has given up, "retry" starts again from the same place', () => t.withPage('article.html', async (p) => {
  const service = await t.service();
  await p.start();
  await p.reading();
  await p.click('next');
  await p.click('next');
  await until(async () => (await p.highlights()).wordIn === 'p2', { message: 'p2' });
  service.down = true;
  await t.engine((e) => { e.giveUpAfter = -1; });
  await p.content('__eraTest.reader.setVoice("zh-CN-YunxiNeural")'); // needs new audio, which can't be had
  await until(async () => (await p.state()).state === 'error', { message: 'the error state', timeout: 20000 });
  const text = await notice(p);
  assert.match(text, /连不上语音服务/);
  assert.ok(!text.includes('自动重试'), text);
  service.down = false;
  await sleep(1500);
  assert.equal((await p.state()).state, 'error', 'nothing happens by itself any more');
  await p.click('retry');
  await p.playing();
  assert.equal((await p.reading()).wordIn, 'p2');
  assert.equal(await notice(p), '');
  await p.content('chrome.storage.local.remove("settings")');
}));

test('a page carries only a stub until reading is asked for, yet the place that was right-clicked is known', () => t.withPage('article.html', async (p) => {
  assert.equal(await p.content('typeof __eraTest'), 'undefined', 'the content script is not loaded yet');
  assert.equal(await p.content('typeof chrome.runtime.onMessage.hasListeners() === "boolean" && chrome.runtime.onMessage.hasListeners()'), false);
  await p.page.evaluate(() => document.getElementById('far').scrollIntoView({ block: 'center' }));
  const start = '它也有第二句话';
  const offset = await p.page.evaluate((s) => document.getElementById('far').textContent.indexOf(s) + 4, start);
  const { x, y } = await p.pointIn('far', offset);
  await p.page.mouse.click(x, y, { button: 'right' });
  await p.start('point');
  await p.playing();
  assert.ok((await p.chunks())[0].startsWith(start), 'reading begins at the sentence that was right-clicked before anything was loaded');
  assert.equal((await p.reading()).wordIn, 'far');
  assert.equal(await p.page.evaluate(() => document.querySelectorAll('#era-read-aloud-host').length), 1);
}, { loaded: false }));
