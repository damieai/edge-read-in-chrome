// End-to-end tests for the settings page and for working the toolbar from the keyboard.
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { session, sleep, until } from './helpers.mjs';

const t = session();
after(() => t.close());

const jumpTo = (p, id) => p.content(`__eraTest.reader.jumpTo(document.getElementById(${JSON.stringify(id)}).firstChild, 0)`);
const wordIn = (p, id) => until(async () => { const h = await p.highlights(); return h.wordIn === id ? h : null; }, { message: `reading in ${id}` });
const stored = (p, key) => p.content(`chrome.storage.local.get(${JSON.stringify(key)}).then((v) => v[${JSON.stringify(key)}] ?? null)`);
const resetSettings = (p) => p.content('chrome.storage.local.remove(["settings", "positions"])');
const openOptions = async () => {
  const page = await t.newPage();
  await page.goto(`chrome-extension://${await t.sw(() => chrome.runtime.id)}/options.html`);
  await page.waitForSelector('#hlColor input');
  return page;
};

test('the settings page changes things at once, also in a page that is being read', () => t.withPage('article.html', async (p) => {
  await resetSettings(p);
  await p.start();
  await p.reading();
  const options = await openOptions();
  try {
    assert.equal(await options.$eval('h1', (el) => el.textContent), '大声朗读 · 设置');
    assert.equal(await options.$eval('#autoScroll', (el) => el.checked), true, 'shows the current settings');
    await options.click('#hlColor input[value="green"]');
    await until(() => p.page.evaluate(() => (CSS.highlights.get('era-sentence-green')?.size ?? 0) > 0), { message: 'the highlight in the reading page to turn green' });
    await options.$eval('#rate', (el) => { el.value = '1.5'; el.dispatchEvent(new Event('input')); el.dispatchEvent(new Event('change')); });
    await until(async () => (await t.audio()).session.targetRate === 1.5, { message: 'the speed of the reading to change' });
    assert.equal(await options.$eval('#rateValue', (el) => el.textContent), '1.5×');
    assert.equal(await p.bar('b.el.rateLabel.textContent'), '1.5×');
    // ...and the other way round: what the toolbar changes shows up on the settings page
    await p.content('__eraTest.reader.setSetting("readCode", true)');
    await until(() => options.$eval('#readCode', (el) => el.checked), { message: 'the settings page to follow the toolbar' });
    // the shortcuts are listed as Chrome has them
    const shortcuts = await options.$$eval('#shortcuts tr', (rows) => rows.map((r) => r.textContent));
    assert.ok(shortcuts.length >= 6 && shortcuts.some((s) => s.startsWith('开始 / 停止朗读')), JSON.stringify(shortcuts));
  } finally {
    await options.close();
    await resetSettings(p);
  }
}));

test('remembered reading positions can be cleared, and remembering can be switched off', () => t.withPage('article.html', async (p) => {
  await resetSettings(p);
  await p.start();
  await p.reading();
  await jumpTo(p, 'p2');
  await wordIn(p, 'p2');
  await p.click('close');
  await until(async () => Object.keys((await stored(p, 'positions')) ?? {}).length === 1, { message: 'the position to be saved' });

  const options = await openOptions();
  try {
    assert.match(await options.$eval('#positionsCount', (el) => el.textContent), /1 个页面/);
    await options.click('#clearPositions');
    await until(async () => (await stored(p, 'positions')) === null, { message: 'the positions to be cleared' });
    await until(() => options.$eval('#positionsCount', (el) => el.textContent.includes('没有')), { message: 'the page to say so' });
    assert.equal(await options.$eval('#clearPositions', (el) => el.disabled), true);
    await options.click('#rememberPosition');
    await until(async () => (await stored(p, 'settings'))?.rememberPosition === false, { message: 'remembering to be switched off' });
  } finally {
    await options.close();
  }
  await p.page.bringToFront();
  await p.start();
  await p.reading();
  await jumpTo(p, 'p2');
  await wordIn(p, 'p2');
  await p.click('close');
  await sleep(600);
  assert.equal(await stored(p, 'positions'), null, 'nothing is remembered any more');
  await resetSettings(p);
}));

test('the "more" panel leads to the settings page', () => t.withPage('article.html', async (p) => {
  await p.start();
  await p.reading();
  await p.click('more');
  const opened = new Promise((resolve) => { const on = (target) => { if (target.url().endsWith('/options.html')) resolve(target); }; (async () => (await t.browser()).on('targetcreated', on))(); });
  await p.bar('b.el.panel.querySelector(".link.start").click()');
  const page = await (await opened).page();
  await page.close();
  await p.page.bringToFront();
}));

test('the toolbar and the list of voices can be worked from the keyboard', () => t.withPage('article.html', async (p) => {
  await resetSettings(p);
  await p.start();
  await p.reading();
  const focused = (expr) => p.bar(`(() => { const a = b.root.activeElement; return a ? (${expr}) : null; })()`);
  await p.bar('b.el.play.focus()');
  await p.page.keyboard.press('ArrowRight');
  assert.equal(await focused('a === b.el.fwd'), true, 'right arrow: the next button');
  await p.page.keyboard.press('End');
  assert.equal(await focused('a === b.el.close'), true);
  await p.page.keyboard.press('Home');
  assert.equal(await focused('a === b.el.prev'), true);

  await p.bar('b.el.voice.focus()');
  await p.page.keyboard.press('Enter');
  await until(() => focused('a.classList.contains("search") && b.voiceList.querySelectorAll(".item").length > 50'), { message: 'the voice panel with its search box focused' });
  await p.page.keyboard.press('ArrowDown');
  assert.equal(await focused('a.dataset.id'), 'zh-CN-XiaoxiaoNeural', 'down from the search box: the voice in use');
  await p.page.keyboard.press('ArrowDown');
  const next = await focused('a.dataset.id');
  assert.ok(next && next !== 'zh-CN-XiaoxiaoNeural', `the voice below it: ${next}`);
  await p.page.keyboard.press('Enter');
  await until(async () => (await t.audio()).session?.voice === next, { message: 'the chosen voice to speak' });
  await p.page.keyboard.press('Home');
  await p.page.keyboard.press('ArrowUp');
  assert.equal(await focused('a.classList.contains("search")'), true, 'up from the first voice: back to the search box');
  await p.page.keyboard.press('Escape');
  assert.equal(await p.bar('b.el.panel.hidden'), true);
  assert.equal(await focused('a === b.el.voice'), true, 'closing gives the focus back to the button');
  await resetSettings(p);
}));
