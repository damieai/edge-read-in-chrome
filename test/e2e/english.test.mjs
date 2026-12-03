// The interface in a browser that is not set to Chinese.
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { session, until } from './helpers.mjs';

const t = session({ lang: 'en-US' });
after(() => t.close());

test('in a browser that is not Chinese the interface is in English', () => t.withPage('article.html', async (p) => {
  await p.page.evaluate(() => {
    const r = document.createRange();
    r.selectNodeContents(document.getElementById('li1'));
    getSelection().removeAllRanges(); getSelection().addRange(r);
  });
  await p.start('selection');
  await p.reading();
  assert.equal(await p.bar('b.el.play.title'), 'Pause');
  assert.equal(await p.bar('b.el.close.title'), 'Close Read Aloud');
  assert.equal(await p.bar('b.el.voiceLabel.textContent'), 'Xiaoxiao');
  await p.click('more');
  assert.match(await p.bar('b.el.panel.textContent'), /Volume.*Sleep timer.*End of paragraph.*Highlight.*Read code blocks.*All settings…/s);
  await p.page.keyboard.press('Escape');
  await until(async () => (await p.state()).state === 'ended', { message: 'the end', timeout: 20000 });
  assert.equal(await p.bar('b.el.noteText.textContent'), 'Finished reading the selection');
  assert.equal(await p.bar('b.el.play.title'), 'Read again');
  assert.match(await t.sw(() => chrome.action.getTitle({})), /^Read aloud/);
  assert.equal(await t.sw(() => chrome.runtime.getManifest().name), 'Read Aloud (Edge voices)');
}));
