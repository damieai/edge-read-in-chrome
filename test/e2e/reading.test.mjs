// End-to-end tests: the built extension in a real Chrome, talking to the real speech service.
// They check behaviour a user would notice — what is read, what is highlighted, what the
// controls do — not internal structure.
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { session, sleep, until } from './helpers.mjs';

const t = session();
after(() => t.close());

test('reads the article: page furniture is skipped, words and sentences are highlighted in step with the audio', () => t.withPage('article.html', async (p) => {
  await p.start();
  await p.playing();
  const first = await p.reading();
  assert.ok(['title', 'p1'].includes(first.wordIn), `reading starts in the article, got ${first.wordIn}`);
  assert.ok(first.sentence.includes(first.word), 'the word is part of the highlighted sentence');

  const text = (await p.chunks()).join('\n');
  assert.ok(text.startsWith('大声朗读功能测试。微软的大声朗读功能'), 'starts at the heading and pauses after it');
  for (const skipped of ['导航', '页脚', '隐藏文字', '屏幕阅读器', '代码块', '[1]']) assert.ok(!text.includes(skipped), `"${skipped}" is not read`);
  assert.ok(text.includes('逐词高亮正在朗读的文字，方便读者跟随'), 'inline markup and the reference mark leave no gap');
  assert.ok(text.includes('名称，价格。苹果，三元'), 'table rows are read cell by cell');
  assert.ok(text.includes('标签甲 标签乙'), 'separate inline boxes are separate words');
  assert.ok(text.includes('第一行文字 第二行文字。隔了一个空行的文字'), 'a blank line splits a block, a single line break does not');
  assert.ok(text.endsWith('最后一段，朗读到这里就结束了。'));

  const a1 = await t.audio();
  const later = await until(async () => { const h = await p.highlights(); return h.word && (h.wordIn !== first.wordIn || h.wordOffset !== first.wordOffset) ? h : null; }, { message: 'the highlight to move on' });
  const a2 = await t.audio();
  assert.ok(a2.time > a1.time, 'audio is advancing');
  assert.ok(later.sentence.includes(later.word));
  assert.equal((await p.state()).voice, 'zh-CN-XiaoxiaoNeural');
  assert.deepEqual(await p.bar('({ visible: b.visible, state: b.state.state, follow: b.state.follow })'), { visible: true, state: 'playing', follow: true });
}));

test('pause freezes audio and highlight; resume continues from the same place', () => t.withPage('article.html', async (p) => {
  await p.start();
  await p.reading();
  await sleep(800);
  await p.click('play');
  await until(async () => (await t.audio()).paused, { message: 'audio to pause' });
  const h1 = await p.highlights(), a1 = await t.audio();
  await sleep(700);
  const h2 = await p.highlights(), a2 = await t.audio();
  assert.equal((await p.state()).state, 'paused');
  assert.equal(a2.time, a1.time);
  assert.deepEqual(h2, h1);
  assert.equal(await p.bar('b.el.play.dataset.mode'), 'play');

  await p.click('play');
  await p.playing();
  await until(async () => (await t.audio()).time > a1.time + 0.3, { message: 'audio to continue' });
  const h3 = await p.highlights();
  assert.ok(h3.word, 'still highlighting');
}));

test('next and previous move by paragraph', () => t.withPage('article.html', async (p) => {
  await p.start();
  await p.reading();
  await p.click('next');
  await until(async () => (await p.highlights()).wordIn === 'p1', { message: 'p1 after next' });
  await p.click('next');
  const inP2 = await until(async () => { const h = await p.highlights(); return h.wordIn === 'p2' ? h : null; }, { message: 'p2 after next' });
  assert.ok(inP2.sentence.startsWith('第二段用来测试'));
  await p.click('prev'); // pressed right away: goes to the paragraph before
  await until(async () => (await p.highlights()).wordIn === 'p1', { message: 'p1 after prev' });
  await sleep(2600);
  const before = await p.highlights();
  assert.ok(before.wordOffset > 3 || before.sentence.startsWith('它会'), 'well into the paragraph by now');
  await p.click('prev'); // after a while: restarts the current paragraph
  const restarted = await until(async () => { const h = await p.highlights(); return h.wordIn === 'p1' && h.word === '微软' ? h : null; }, { message: 'p1 to restart' });
  assert.ok(restarted.sentence.startsWith('微软的大声朗读'));
}));

test('speed changes apply at once, are re-synthesized natively ahead, and are remembered', () => t.withPage('article.html', async (p) => {
  await p.start();
  await p.reading();
  await until(async () => (await t.audio()).session.segs.length >= 2, { message: 'the next piece to be prefetched' });
  const before = await t.audio();
  assert.equal(before.rate, 1);
  assert.ok(before.session.segs.every((g) => g.rate === 1));

  await p.content('__eraTest.reader.setRate(1.5, true)');
  // the piece being played was made at 1x, so the player makes up the difference right away
  await until(async () => Math.abs((await t.audio()).rate - 1.5) < 0.01, { message: 'playback to speed up' });
  // what was prefetched at 1x is replaced by audio the service renders at 1.5x itself
  const ahead = await until(async () => { const a = await t.audio(); const g = a.session.segs.find((x) => x.index === 1); return g && g.rate === 1.5 && g.base !== null ? a : null; }, { message: 'prefetched audio at the new speed' });
  assert.equal(ahead.session.segs.filter((g) => g.index === 1).length, 1);
  assert.equal(ahead.session.segs.find((g) => g.index === 1).base, ahead.session.segs.find((g) => g.index === 0).end, 'the new piece starts exactly where the current one ends');

  const t1 = (await t.audio()).time;
  await sleep(1000);
  const gained = (await t.audio()).time - t1;
  assert.ok(gained > 1.25 && gained < 1.8, `audio runs at about 1.5x (advanced ${gained.toFixed(2)}s in 1s)`);
  assert.ok((await p.highlights()).word, 'highlight keeps following');

  // beyond what the service can do natively (2x) the player adds the rest
  await p.content('__eraTest.reader.setRate(3, true)');
  await p.click('next');
  await until(async () => { const a = await t.audio(); return a.session?.segs[0]?.rate === 2 && Math.abs(a.rate - 1.5) < 0.01; }, { message: '3x = 2x native + 1.5x player' });
  assert.equal((await p.content('chrome.storage.local.get("settings")')).settings.rate, 3);
  assert.equal(await p.bar('b.el.rateLabel.textContent'), '3.0×');
  await p.content('__eraTest.reader.setRate(1, true)');
}));

test('"read selection" reads exactly the selection and then stops', () => t.withPage('article.html', async (p) => {
  await p.page.evaluate(() => {
    const node = document.getElementById('p2').firstChild;
    const r = document.createRange();
    r.setStart(node, 3); r.setEnd(node, 14);
    getSelection().removeAllRanges(); getSelection().addRange(r);
  });
  await p.start('selection');
  await p.playing();
  assert.deepEqual(await p.chunks(), ['用来测试段落之间的跳转']);
  const h = await p.reading();
  assert.equal(h.wordIn, 'p2');
  await until(async () => (await p.state()).state === 'ended', { message: 'the selection to finish', timeout: 20000 });
  assert.equal((await p.highlights()).sentence, '', 'highlight is cleared at the end');
  assert.equal(await p.bar('b.el.play.dataset.mode'), 'play');
}));

test('starting with a selection reads from the selection to the end of the page', () => t.withPage('article.html', async (p) => {
  await p.page.evaluate(() => {
    const node = document.getElementById('p2').firstChild;
    const r = document.createRange();
    r.setStart(node, 14); r.setEnd(node, 20);
    getSelection().removeAllRanges(); getSelection().addRange(r);
  });
  await p.start('auto');
  await p.playing();
  const text = (await p.chunks()).join('\n');
  assert.ok(text.startsWith('。这一段有两句话') || text.startsWith('这一段有两句话'), `starts at the selection: ${text.slice(0, 20)}`);
  assert.ok(text.includes('列表和表格') && text.endsWith('最后一段，朗读到这里就结束了。'));
  assert.equal(await p.page.evaluate(() => getSelection().isCollapsed), true, 'the selection is cleared so the highlight shows');
}));

test('"read from here" starts at the sentence that was right-clicked', () => t.withPage('article.html', async (p) => {
  await p.page.evaluate(() => document.getElementById('far').scrollIntoView({ block: 'center' }));
  const sentence = '它也有第二句话';
  const offset = await p.page.evaluate((s) => document.getElementById('far').textContent.indexOf(s) + 4, sentence);
  const { x, y } = await p.pointIn('far', offset);
  await p.page.mouse.click(x, y, { button: 'right' });
  await p.start('point');
  await p.playing();
  assert.ok((await p.chunks())[0].startsWith(sentence), 'begins at the start of that sentence, not mid-word');
  assert.equal((await p.reading()).wordIn, 'far');
}));

test('on a scrolled page reading starts with what is on screen', () => t.withPage('article.html', async (p) => {
  await p.page.evaluate(() => window.scrollTo(0, document.getElementById('far').getBoundingClientRect().top + scrollY - 150));
  await p.start();
  await p.playing();
  assert.ok((await p.chunks())[0].startsWith('这是页面下方很远的一段文字'));
}));

test('Alt+click jumps to the clicked sentence', () => t.withPage('article.html', async (p) => {
  await p.start();
  await p.reading();
  const offset = await p.page.evaluate(() => document.getElementById('p2').textContent.indexOf('这一段有两句话') + 3);
  const { x, y } = await p.pointIn('p2', offset);
  await p.page.keyboard.down('Alt');
  await p.page.mouse.click(x, y);
  await p.page.keyboard.up('Alt');
  const h = await until(async () => { const v = await p.highlights(); return v.wordIn === 'p2' ? v : null; }, { message: 'reading to jump to p2' });
  assert.ok(h.sentence.startsWith('这一段有两句话'));
}));

test('the page scrolls to follow the reading; scrolling away pauses following until asked back', () => t.withPage('article.html', async (p) => {
  const inView = (id) => p.page.evaluate((id) => { const r = document.getElementById(id).getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight; }, id);
  await p.page.evaluate(() => document.getElementById('br').scrollIntoView({ block: 'center' }));
  const { x, y } = await p.pointIn('br', 12);
  await p.page.mouse.click(x, y, { button: 'right' });
  await p.start('point');
  await p.reading();
  assert.equal(await inView('far'), false, 'the next paragraph is far below');
  await until(async () => (await p.highlights()).wordIn === 'far', { message: 'reading to reach the far paragraph', timeout: 25000 });
  await until(() => inView('far'), { message: 'the page to scroll to it' });
  await sleep(1000); // let the smooth scroll finish: Chrome drops synthetic wheel input while it animates

  await p.page.mouse.move(500, 400);
  await p.page.mouse.wheel({ deltaY: -900 });
  await until(async () => (await p.bar('b.state.follow')) === false, { message: 'following to pause' });
  assert.equal(await p.bar('b.el.locate.hidden'), false, 'the "back to reading position" button appears');
  await sleep(1200);
  assert.equal(await inView('far'), false, 'the page stays where the user put it');
  await p.click('locate');
  await until(() => inView('far'), { message: 'the page to return to the reading position' });
  assert.equal(await p.bar('b.state.follow'), true);
}));

test('stopping removes every trace from the page and silences the audio', () => t.withPage('article.html', async (p) => {
  await p.start();
  await p.reading();
  assert.equal(await p.page.evaluate(() => !!document.getElementById('era-read-aloud-host')), true);
  assert.deepEqual(await t.sw(() => chrome.storage.session.get('active').then((v) => !!v.active)), true);
  await p.click('close');
  await until(async () => (await t.audio()).session === null, { message: 'the engine to stop' });
  assert.equal((await t.audio()).hasSrc, false);
  assert.equal((await p.state()).active, false);
  assert.equal(await p.page.evaluate(() => !!document.getElementById('era-read-aloud-host')), false);
  assert.equal(await p.page.evaluate(() => CSS.highlights.has('era-word') || CSS.highlights.has('era-sentence')), false);
  assert.equal(await t.sw(() => chrome.storage.session.get('active').then((v) => !!v.active)), false);
}));

test('an English page without a lang attribute gets an English voice; choosing another voice switches at once', () => t.withPage('english.html', async (p) => {
  await p.start();
  await p.playing();
  const s = await p.state();
  assert.equal(s.lang, 'en');
  assert.equal(s.voice, 'en-US-AvaMultilingualNeural');
  const h = await p.reading();
  assert.ok(await p.page.evaluate(() => CSS.highlights.get('era-word-dark').size > 0), 'the dark-page colours are used on a dark page');
  await until(async () => (await p.highlights()).wordIn === 'e1', { message: 'reading to reach the paragraph' });

  await p.content('__eraTest.reader.setVoice("en-US-BrianMultilingualNeural")');
  await until(async () => (await t.audio()).session?.voice === 'en-US-BrianMultilingualNeural', { message: 'the new voice to take over' });
  const again = await p.reading();
  assert.equal(again.wordIn, 'e1', 'continues in the same paragraph');
  assert.equal((await p.content('chrome.storage.local.get("settings")')).settings.voices.en, 'en-US-BrianMultilingualNeural');
  assert.equal(await p.bar('b.el.voiceLabel.textContent'), 'Brian');
  await p.content('chrome.storage.local.remove("settings")');
  assert.ok(h.word);
}));

test('the voice list loads into the toolbar, grouped with the page language first', () => t.withPage('article.html', async (p) => {
  await p.start();
  await p.playing();
  await p.click('voice');
  const list = await until(() => p.bar('(() => { const items = [...b.voiceList.querySelectorAll(".item")]; return items.length > 50 ? { count: items.length, firstGroup: b.voiceList.querySelector(".group").textContent, first: items[0].dataset.id, on: b.voiceList.querySelector(".item.on")?.dataset.id } : null; })()'), { message: 'voices to load' });
  assert.equal(list.firstGroup, '当前页面语言');
  assert.ok(list.first.startsWith('zh-'));
  assert.equal(list.on, 'zh-CN-XiaoxiaoNeural');
}));

test('text inside shadow DOM (even closed) is read in rendered order and highlighted', () => t.withPage('shadow.html', async (p) => {
  await p.start();
  await p.playing();
  assert.equal((await p.chunks()).join(''), '影子组件之前的普通段落。 影子组件内部的文字。 通过插槽传入的文字。 影子组件的结尾。 影子组件之后的普通段落。');
  await p.click('next');
  const inside = await until(() => p.content('(() => { const r = [...(CSS.highlights.get("era-word") ?? [])][0]; return r && r.startContainer.getRootNode() instanceof ShadowRoot ? r.toString() : null; })()'), { message: 'a highlighted word inside the shadow root' });
  assert.ok('影子组件内部的文字'.includes(inside));
}));

test('reading inside a cross-origin iframe is driven from the toolbar in the top page', () => t.withPage('frames.html', async (p) => {
  const frame = await until(() => p.page.frames().find((f) => f.url().includes('inner.html')), { message: 'the iframe' });
  await frame.waitForSelector('#in2');
  const frameId = await t.sw(async (url) => {
    const tab = (await chrome.tabs.query({})).find((x) => x.url === url);
    const res = await chrome.scripting.executeScript({ target: { tabId: tab.id, allFrames: true }, func: () => location.href });
    return res.find((r) => r.result.includes('inner.html')).frameId;
  }, p.page.url());
  assert.notEqual(frameId, 0);

  await p.start('auto', frameId);
  await until(async () => (await p.bar('b.visible && b.state.state')) === 'playing', { message: 'the top frame toolbar to show playback' });
  const h = await p.reading(frame);
  assert.equal(h.wordIn, 'in1');
  assert.equal((await p.highlights()).word, '', 'nothing is highlighted in the outer page');

  await p.click('next'); // a toolbar button in the top frame controls the reader in the iframe
  await until(async () => (await p.highlights(frame)).wordIn === 'in2', { message: 'the iframe reader to skip ahead' });
  await p.click('close');
  await until(async () => (await t.audio()).session === null, { message: 'the engine to stop' });
  assert.equal(await p.bar('b.visible'), false);
}));

test('the toolbar button starts reading in the frame that holds the selection, and stops on the second click', () => t.withPage('frames.html', async (p) => {
  const frame = await until(() => p.page.frames().find((f) => f.url().includes('inner.html')), { message: 'the iframe' });
  await frame.waitForSelector('#in2');
  await frame.evaluate(() => {
    const r = document.createRange();
    r.selectNodeContents(document.getElementById('in2'));
    getSelection().removeAllRanges(); getSelection().addRange(r);
  });
  const clickAction = () => t.sw(async (url) => {
    const tab = (await chrome.tabs.query({})).find((x) => x.url === url);
    chrome.action.onClicked.dispatch(tab);
  }, p.page.url());
  await clickAction();
  const h = await p.reading(frame);
  assert.equal(h.wordIn, 'in2');
  assert.equal(await t.sw(async (url) => chrome.action.getBadgeText({ tabId: (await chrome.tabs.query({})).find((x) => x.url === url).id }), p.page.url()), '♪');
  await clickAction();
  await until(async () => (await t.audio()).session === null, { message: 'the second click to stop reading' });
  assert.equal(await t.sw(async (url) => chrome.action.getBadgeText({ tabId: (await chrome.tabs.query({})).find((x) => x.url === url).id }), p.page.url()), '');
}));

test('starting in another tab stops the first one; closing the reading tab stops the audio', () => t.withPage('article.html', async (a) => {
  await a.start();
  await a.reading();
  await t.withPage('english.html', async (b) => {
    await b.start();
    await until(async () => (await a.state()).active === false, { message: 'the first tab to stop' });
    assert.equal(await a.page.evaluate(() => !!document.getElementById('era-read-aloud-host')), false);
    await b.playing();
    assert.equal((await t.audio()).session.voice, 'en-US-AvaMultilingualNeural');
    await b.page.close();
    await until(async () => (await t.audio()).session === null, { message: 'audio to stop with its tab' });
  });
}));

test('reading resumes where it was after Chrome closes the idle audio document', () => t.withPage('article.html', async (p) => {
  await p.start();
  await p.reading();
  await p.click('next');
  await p.click('next');
  await until(async () => (await p.highlights()).wordIn === 'p2', { message: 'p2' });
  await p.click('play');
  await until(async () => (await p.state()).state === 'paused', { message: 'pause' });
  await t.sw(() => chrome.offscreen.closeDocument()); // what Chrome does after ~30 s of silence
  assert.equal(await t.offscreen(), null);
  await p.click('play');
  await p.playing();
  const h = await p.reading();
  assert.equal(h.wordIn, 'p2', 'continues in the paragraph it was paused in');
}));

test('when the speech service is unreachable the toolbar says so, and retry recovers', () => t.withPage('article.html', async (p) => {
  // Audio for this page may still be in the engine's replay cache from an earlier test.
  await (await t.offscreen())?.evaluate(() => __engine.cache.clear());
  await t.sw(() => chrome.declarativeNetRequest.updateSessionRules({ addRules: [{ id: 99, priority: 9, action: { type: 'block' }, condition: { requestDomains: ['speech.platform.bing.com'], resourceTypes: ['websocket'] } }] }));
  try {
    await p.start();
    await until(async () => (await p.state()).state === 'error', { message: 'the error state', timeout: 30000 });
    assert.equal(await p.bar('b.el.note.hidden'), false);
    assert.match(await p.bar('b.el.noteText.textContent'), /朗读中断：连不上语音服务。请先检查网络/, 'says in Chinese what is wrong and what to do');
    assert.equal(await p.bar('b.el.retry.hidden'), false);
  } finally {
    await t.sw(() => chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [99] }));
  }
  await p.click('retry');
  await p.playing();
  assert.ok((await p.reading()).word);
  assert.equal(await p.bar('b.el.note.hidden'), true);
}));
