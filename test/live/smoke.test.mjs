// A few checks against Microsoft's real speech service: that the extension still gets voices and
// audio from it, and that the word timings it sends still line up with the text. Everything else
// is tested against the stand-in (test/e2e), which is quick and always there; these need the
// network, and fail when the service is having a slow spell.
//   npm run e2e:live
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { session, until } from '../e2e/helpers.mjs';

const t = session({ live: true });
after(() => t.close());
const patient = { timeout: 60000 };

test('a Chinese article is read by the real service, with the highlight following the audio', () => t.withPage('article.html', async (p) => {
  await p.start();
  const first = await until(async () => { const h = await p.highlights(); return h.word ? h : null; }, { ...patient, message: 'a highlighted word' });
  assert.ok(first.sentence.includes(first.word), 'the word is part of the highlighted sentence');
  assert.equal((await p.state()).voice, 'zh-CN-XiaoxiaoNeural');
  const a1 = await t.audio();
  const later = await until(async () => { const h = await p.highlights(); return h.word && (h.wordIn !== first.wordIn || h.wordOffset !== first.wordOffset) ? h : null; }, { ...patient, message: 'the highlight to move on' });
  assert.ok((await t.audio()).time > a1.time, 'audio is advancing');
  assert.ok(later.sentence.includes(later.word));
  // the highlighted word is the one the service timed for this moment
  const check = await p.content(`(() => {
    const r = __eraTest.reader, pos = r.position();
    const seg = r.segs.findLast((g) => g.base <= pos);
    const word = seg.words.findLast((w) => w[2] <= pos - seg.base);
    return { expected: r.plan.chunk(seg.index).text.slice(word[0], word[1]), shown: [...(CSS.highlights.get('era-word') ?? [])].map((x) => x.toString()).join('') };
  })()`);
  assert.equal(check.shown, check.expected);
}));

test('an English page is read by an English voice, and the real voice list loads', () => t.withPage('english.html', async (p) => {
  await p.start();
  const h = await until(async () => { const v = await p.highlights(); return v.word ? v : null; }, { ...patient, message: 'a highlighted word' });
  assert.match(h.word, /^[A-Za-z']+$/);
  assert.equal((await t.audio()).session.voice, 'en-US-AvaMultilingualNeural');
  await p.click('voice');
  const count = await until(() => p.bar('b.voiceList.querySelectorAll(".item").length > 100 ? b.voiceList.querySelectorAll(".item").length : 0'), { ...patient, message: 'the voices' });
  assert.ok(count > 100, `${count} voices`);
}));

test('with real audio too, moving to the next sentence needs no new request', () => t.withPage('article.html', async (p) => {
  await p.start();
  await until(async () => { const h = await p.highlights(); return h.word ? h : null; }, { ...patient, message: 'a highlighted word' });
  await until(async () => (await t.audio()).session.segs.find((g) => g.index === 0)?.end != null, { ...patient, message: 'the first piece to arrive in full' });
  const gen = (await p.state()).gen;
  await p.click('fwd');
  const h = await until(async () => { const v = await p.highlights(); return v.wordIn === 'p1' ? v : null; }, { timeout: 2000, message: 'the first sentence of the paragraph, at once' });
  assert.ok(h.sentence.startsWith('微软的大声朗读'));
  assert.equal((await p.state()).gen, gen, 'the same engine session');
  const t1 = (await t.audio()).time;
  await until(async () => (await t.audio()).time > t1 + 0.5, { message: 'audio to play on from there' });
}));
