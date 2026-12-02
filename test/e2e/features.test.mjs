// End-to-end tests for the comforts around reading: moving by sentence, progress, volume, the
// sleep timer, remembering where reading stopped, voices per language, tidied-up text, highlight
// styles, and what happens when reading ends or the page changes under it.
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { session, sleep, until } from './helpers.mjs';

const t = session();
after(() => t.close());

const reader = (p, expr) => p.content(`(() => { const r = __eraTest.reader; return ${expr}; })()`);
const jumpTo = (p, id) => p.content(`__eraTest.reader.jumpTo(document.getElementById(${JSON.stringify(id)}).firstChild, 0)`);
const wordIn = (p, id, message = `reading in ${id}`) => until(async () => { const h = await p.highlights(); return h.wordIn === id ? h : null; }, { message });
const notice = (p) => p.bar('b.el.note.hidden ? "" : b.el.noteText.textContent');
const engine = async (fn) => (await t.offscreen()).evaluate(fn);
const resetSettings = (p) => p.content('chrome.storage.local.remove(["settings", "positions"])');

test('previous and next sentence move one sentence at a time', () => t.withPage('article.html', async (p) => {
  await p.start();
  await p.reading();
  await p.click('fwd');
  const first = await wordIn(p, 'p1');
  assert.ok(first.sentence.startsWith('微软的大声朗读'));
  await p.click('fwd');
  await until(async () => (await p.highlights()).sentence.startsWith('它会'), { message: 'the second sentence of p1' });
  await p.click('back'); // pressed right away: the sentence before
  await until(async () => (await p.highlights()).sentence.startsWith('微软的大声朗读'), { message: 'back to the first sentence' });
  await sleep(2200);
  assert.ok((await p.highlights()).wordOffset > 0, 'well into the sentence by now');
  await p.click('back'); // after a while: this sentence again
  await until(async () => { const h = await p.highlights(); return h.wordIn === 'p1' && h.word === '微软'; }, { message: 'the sentence to restart' });
  await p.click('back');
  await p.click('back');
  await wordIn(p, 'title', 'the heading, across the paragraph boundary');
  // the shortcuts and the media "seek" keys do the same
  await p.command({ type: 'cmd', cmd: 'next-sentence' });
  await wordIn(p, 'p1');
}));

test('the toolbar shows how far along reading is and how long is left', () => t.withPage('article.html', async (p) => {
  await p.start();
  await p.reading();
  const early = await until(async () => { const s = await p.bar('({ progress: b.state.progress, remaining: b.state.remaining, label: b.el.time.textContent, hidden: b.el.time.hidden })'); return s.progress !== null ? s : null; }, { message: 'progress to appear' });
  assert.ok(early.progress < 0.2, `near the start: ${early.progress}`);
  assert.ok(early.remaining > 20 && early.remaining < 300, `a plausible time left: ${early.remaining}`);
  assert.equal(early.hidden, false);
  assert.match(early.label, /^剩 /);
  await jumpTo(p, 'last');
  await wordIn(p, 'last');
  const late = await until(async () => { const s = await p.bar('({ progress: b.state.progress, remaining: b.state.remaining, width: b.el.fill.style.width })'); return s.progress > 0.8 ? s : null; }, { message: 'progress near the end' });
  assert.ok(late.remaining < early.remaining);
  assert.ok(parseFloat(late.width) > 80);
  // twice the speed, half the time
  await reader(p, 'r.setRate(2, true)');
  await until(async () => (await p.bar('b.state.remaining')) < late.remaining * 0.7, { message: 'time left to follow the speed' });
  await reader(p, 'r.setRate(1, true)');
}));

test('the volume slider sets the loudness and is remembered', () => t.withPage('article.html', async (p) => {
  await p.start();
  await p.reading();
  assert.equal(await engine(() => document.getElementById('audio').volume), 1);
  await p.click('more');
  await p.bar('(b.volSlider.value = "40", b.volSlider.dispatchEvent(new Event("input", { bubbles: true })), b.volSlider.dispatchEvent(new Event("change", { bubbles: true })))');
  await until(() => engine(() => Math.abs(document.getElementById('audio').volume - 0.4) < 0.001), { message: 'the volume to change' });
  assert.equal(await p.bar('b.volValue.textContent'), '40%');
  await p.page.keyboard.press('Escape');
  await p.click('next'); // a new engine session keeps it
  await wordIn(p, 'p1');
  assert.ok(await engine(() => Math.abs(document.getElementById('audio').volume - 0.4) < 0.001));
  assert.equal((await p.content('chrome.storage.local.get("settings")')).settings.volume, 0.4);
  await resetSettings(p);
}));

test('the sleep timer pauses at the end of the paragraph, or after a set time', () => t.withPage('article.html', async (p) => {
  await p.start();
  await p.reading();
  await reader(p, 'r.setSleep("block")');
  assert.equal(await p.bar('b.el.more.dataset.dot'), '1');
  await until(async () => (await p.state()).state === 'paused', { message: 'reading to pause after the heading', timeout: 20000 });
  assert.match(await notice(p), /这一段读完了/);
  assert.equal(await p.bar('b.state.sleep'), null);
  await p.click('play');
  const next = await wordIn(p, 'p1');
  assert.ok(next.sentence.startsWith('微软的大声朗读'), 'the next paragraph starts from its beginning');
  assert.equal(await notice(p), '');

  await reader(p, 'r.setSleep("time", 0.04)'); // 2.4 seconds
  assert.equal(await p.bar('b.state.sleep.kind'), 'time');
  await until(async () => (await p.state()).state === 'paused', { message: 'the timer to pause reading', timeout: 10000 });
  assert.equal((await t.audio()).paused, true);
  assert.match(await notice(p), /定时已到/);
  await p.click('play');
  await p.playing();
}));

test('where reading stopped is remembered and offered on the next visit', () => t.withPage('article.html', async (p) => {
  await resetSettings(p);
  await p.start();
  await p.reading();
  await jumpTo(p, 'p2');
  await wordIn(p, 'p2');
  await p.click('close');
  const saved = await until(async () => Object.values((await p.content('chrome.storage.local.get("positions")')).positions ?? {})[0], { message: 'the position to be saved' });
  assert.ok(saved.sentence.startsWith('第二段用来测试'));

  await p.start();
  await p.reading();
  await until(async () => /上次读到/.test(await notice(p)), { message: 'the offer to continue' });
  assert.equal(await p.bar('b.el.retry.textContent'), '从那里继续');
  assert.ok(['title', 'p1'].includes((await p.highlights()).wordIn), 'meanwhile reading starts as usual');
  await p.click('retry');
  const h = await wordIn(p, 'p2');
  assert.ok(h.sentence.startsWith('第二段用来测试'));
  assert.equal(await notice(p), '');

  // reading the page to its end clears the bookmark
  await jumpTo(p, 'last');
  await until(async () => (await p.state()).state === 'ended', { message: 'the end of the page', timeout: 20000 });
  await until(async () => Object.keys((await p.content('chrome.storage.local.get("positions")')).positions ?? {}).length === 0, { message: 'the saved position to be cleared' });
}));

test('a paragraph in another language gets a voice for that language', () => t.withPage('article.html', async (p) => {
  await p.start();
  await p.reading();
  const texts = await p.chunks();
  assert.ok(texts.includes('This paragraph is written in English to check mixed language text. It has two sentences.'), 'the English paragraph is a request of its own');
  await jumpTo(p, 'p3');
  await wordIn(p, 'p3');
  const voiceNow = () => engine(() => { const a = document.getElementById('audio'), s = __engine.s; return s.segs.findLast((g) => g.base !== null && g.base <= a.currentTime + 0.05)?.voice; });
  assert.equal(await voiceNow(), 'en-US-AvaMultilingualNeural');
  assert.equal((await p.state()).voice, 'zh-CN-XiaoxiaoNeural', 'the page as a whole is still Chinese');
  await until(async () => (await p.bar('b.el.voiceLabel.textContent')) === 'Ava', { message: 'the toolbar to show the voice that is speaking' });
  await wordIn(p, 'br', 'the next Chinese paragraph');
  assert.equal(await voiceNow(), 'zh-CN-XiaoxiaoNeural');
  await until(async () => (await p.bar('b.el.voiceLabel.textContent')) === '晓晓', { message: 'the toolbar to switch back' });

  // switched off: one voice reads everything
  await reader(p, 'r.setSetting("autoLang", false)');
  await jumpTo(p, 'p3');
  await wordIn(p, 'p3');
  assert.equal(await voiceNow(), 'zh-CN-XiaoxiaoNeural');
  await resetSettings(p);
}));

test('links, emoji and rows of symbols are tidied up for listening, unless switched off', () => t.withPage('features.html', async (p) => {
  await resetSettings(p);
  await p.start();
  await p.reading();
  const tidy = (await p.chunks()).join(' ');
  assert.ok(tidy.includes('项目地址是 github.com，欢迎查看。'), tidy);
  assert.ok(tidy.includes('分隔线 之后的内容！'), tidy);
  assert.ok(!tidy.includes('https') && !tidy.includes('😀') && !tidy.includes('='));
  // the site name is highlighted where it stands in the address
  await jumpTo(p, 'u1');
  const h = await until(async () => { const v = await p.highlights(); return v.word.includes('github') ? v : null; }, { message: 'the site name to be read', timeout: 20000 });
  assert.equal(h.wordIn, 'u1');

  await reader(p, 'r.setSetting("cleanText", false)');
  await until(async () => (await p.chunks()).join(' ').includes('https://github.com/rany2/edge-tts'), { message: 'the full address to be read again' });
  const raw = (await p.chunks()).join(' ');
  assert.ok(raw.includes('😀') && raw.includes('====='));
  assert.equal((await p.highlights()).wordIn ?? 'u1', 'u1', 'reading continues in the same paragraph');
  await resetSettings(p);
}));

test('highlight color and style can be chosen', () => t.withPage('article.html', async (p) => {
  await p.start();
  await p.reading();
  const sizes = () => p.page.evaluate(() => Object.fromEntries([...CSS.highlights].map(([name, h]) => [name, h.size]).filter(([, n]) => n)));
  assert.deepEqual(Object.keys(await sizes()).sort(), ['era-sentence', 'era-word']);
  await p.click('more');
  await p.bar('b.swatches.find((x) => x.dataset.color === "green").click()');
  await until(async () => Object.keys(await sizes()).sort().join() === 'era-sentence-green,era-word-green', { message: 'green highlights' });
  assert.equal(await p.page.evaluate(() => getComputedStyle(document.getElementById('title'), '::highlight(era-word-green)').backgroundColor), 'rgb(125, 220, 140)');
  await p.bar('b.modeChips.find((x) => x.dataset.mode === "sentence").click()');
  await until(async () => Object.keys(await sizes()).join() === 'era-sentence-green', { message: 'only the sentence to be highlighted' });
  await p.bar('b.modeChips.find((x) => x.dataset.mode === "off").click()');
  await until(async () => Object.keys(await sizes()).length === 0, { message: 'no highlight at all' });
  assert.equal((await p.state()).state, 'playing');
  assert.deepEqual(await p.content('chrome.storage.local.get("settings").then((s) => [s.settings.hlColor, s.settings.hlMode])'), ['green', 'off']);
  await p.page.keyboard.press('Escape');
  await resetSettings(p);
}));

test('voices chosen recently are listed first', () => t.withPage('article.html', async (p) => {
  await p.start();
  await p.reading();
  await reader(p, 'r.setVoice("zh-CN-YunxiNeural")');
  await until(async () => (await t.audio()).session?.voice === 'zh-CN-YunxiNeural', { message: 'the voice to change' });
  await p.click('voice');
  const list = await until(() => p.bar('(() => { const items = [...b.voiceList.querySelectorAll(".item")]; return items.length > 50 ? { firstGroup: b.voiceList.querySelector(".group").textContent, first: items[0].dataset.id } : null; })()'), { message: 'voices to load' });
  assert.deepEqual(list, { firstGroup: '最近使用', first: 'zh-CN-YunxiNeural' });
  await p.page.keyboard.press('Escape');
  await resetSettings(p);
}));

test('at the end the toolbar says so, the badge goes, and the toolbar leaves by itself', () => t.withPage('article.html', async (p) => {
  await reader(p, 'r.endLinger = 1500');
  await p.page.evaluate(() => {
    const r = document.createRange();
    r.selectNodeContents(document.getElementById('li1'));
    getSelection().removeAllRanges(); getSelection().addRange(r);
  });
  await p.start('selection');
  const tabId = await t.sw(async (url) => (await chrome.tabs.query({})).find((x) => x.url === url).id, p.page.url());
  await until(() => t.sw((tabId) => chrome.action.getBadgeText({ tabId }).then((x) => x === '♪'), tabId), { message: 'the reading badge' });
  await until(async () => (await p.state()).state === 'ended', { message: 'the end', timeout: 20000 });
  assert.equal(await notice(p), '选中的内容读完了');
  await until(() => t.sw((tabId) => chrome.action.getBadgeText({ tabId }).then((x) => x === ''), tabId), { message: 'the badge to go' });
  await until(async () => (await p.state()).active === false, { message: 'the toolbar to leave' });
  assert.equal(await p.page.evaluate(() => !!document.getElementById('era-read-aloud-host')), false);
  assert.equal((await t.audio())?.session ?? null, null);
}));

test('when the page replaces the text being read, reading stops and says why; play reads the new text', () => t.withPage('article.html', async (p) => {
  await p.start();
  await p.reading();
  // what a single-page site does on "navigation"
  await p.page.evaluate(() => {
    history.pushState({}, '', `${location.pathname}${location.search}&view=next`);
    document.getElementById('article').innerHTML = '<h1 id="n1">新的页面标题</h1><p id="n2">这是换上来的新内容，原来的文章已经不在了。</p>';
  });
  await until(async () => (await p.state()).state === 'ended', { message: 'reading to stop', timeout: 10000 });
  assert.match(await notice(p), /页面内容已经变了/);
  await until(async () => ((await t.audio())?.session ?? null) === null, { message: 'the audio to stop' });
  assert.equal((await p.state()).active, true, 'the toolbar stays to say so');
  await p.click('play');
  const h = await p.reading();
  assert.ok(['n1', 'n2'].includes(h.wordIn), `reads the new content, got ${h.wordIn}`);
}));

test('the toolbar at the bottom of the window opens its panels upwards and the text keeps clear of it', () => t.withPage('article.html', async (p) => {
  await p.content('chrome.storage.local.set({ settings: { barPos: { cx: 0.5, top: 5000 } } })');
  await p.start();
  await p.reading();
  const place = await until(() => p.bar('(() => { const r = b.el.bar.getBoundingClientRect(); return r.bottom > innerHeight - 20 ? { bottom: r.bottom, up: b.el.wrap.classList.contains("up"), insets: b.insets() } : null; })()'), { message: 'the toolbar at the bottom' });
  assert.equal(place.up, true);
  assert.ok(place.insets.bottom > 50 && place.insets.top < 40, JSON.stringify(place.insets));
  await p.click('more');
  const panel = await p.bar('(() => { const r = b.el.panel.getBoundingClientRect(), bar = b.el.bar.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, barTop: bar.top }; })()');
  assert.ok(panel.top >= 0 && panel.bottom <= panel.barTop, `the panel is above the toolbar and on screen: ${JSON.stringify(panel)}`);
  // the shortcuts shown are the ones Chrome really has
  const keys = await t.sw(() => chrome.commands.getAll().then((all) => Object.fromEntries(all.map((c) => [c.name, c.shortcut]))));
  const hint = await until(() => p.bar('b.hint.textContent.includes("开始 / 停止") ? b.hint.textContent : null'), { message: 'the shortcut hints' });
  if (keys.toggle) assert.ok(hint.includes(keys.toggle.split('+').at(-1)), hint);
  else assert.ok(hint.includes('未设置'));
  await p.page.keyboard.press('Escape');
  await resetSettings(p);
}));
