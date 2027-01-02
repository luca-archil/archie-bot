// A bot looks up what its owner and it said earlier in their one private chat.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findBack, LOOK_BACK, lookBackNote, previewWithoutLookBack, takeLookBack } from '../src/look-back.js';

test('the line the bot writes is taken out of the answer and never shows while it is written', () => {
  assert.deepEqual(takeLookBack('One moment.\n[look back: the plumber ]'), { asked: ['the plumber'], text: 'One moment.' });
  assert.deepEqual(takeLookBack('[Look Back: a]\n[look back: a]\n[look back: b]\n[look back:  ]\n[look back: c]\n[look back: d]'), { asked: ['a', 'b', 'c'], text: '' });
  assert.deepEqual(takeLookBack('I write [look back: a] there'), { asked: [], text: 'I write [look back: a] there' });
  assert.deepEqual(takeLookBack(undefined), { asked: [], text: undefined });
  for (const half of ['[', '[lo', '[look ', '[look back', '[look back: pl', '[look back: pl]']) assert.equal(previewWithoutLookBack(`Sure.\n${half}`).trim(), 'Sure.', half);
  for (const other of ['a [look', '[looks', '[link](x)']) assert.equal(previewWithoutLookBack(other), other);
  assert.deepEqual(takeLookBack(lookBackNote()).asked, [], 'the note itself asks for nothing');
});

test('found by its words: the rare ones count for more, a day too, oldest first and no more than fits', () => {
  const said = (day, theirs, answer = 'ok') => ({ at: new Date(`2026-12-${day}T10:00:00Z`), said: theirs, answer });
  const all = [said('01', 'the plumber is called Ása'), said('02', 'the tap drips'), said('03', 'the weather'), said('04', null, 'The PLUMBER comes on friday'), said('05', 'the end')];
  const back = (...asked) => findBack(all, asked).map((e) => all.indexOf(e));
  assert.deepEqual([back('the plumber'), back('ása?'), back('2026-12-03'), back('tap', 'weather'), back('giraffe'), back('?!'), back('100%_')], [[0, 3], [0], [2], [1, 2], [], [], []]);
  const many = Array.from({ length: 40 }, (_, i) => said('06', `plumber ${i}`));
  assert.deepEqual(findBack(many, ['plumber']).map((e) => e.said), many.slice(-LOOK_BACK.exchanges).map((e) => e.said), 'the newest of equals');
  assert.deepEqual(findBack(many, ['plumber'], { exchanges: 9, chars: 25 }).map((e) => e.said), ['plumber 38', 'plumber 39']);
});

test('of a long one the part with the words is given, wherever in it that is', () => {
  const long = `${'hm '.repeat(3000)}the boiler code is 77 ${'so '.repeat(2000)}`;
  const e = { at: new Date('2026-12-07T10:00:00Z'), said: 'short', answer: long };
  const [{ said, answer }] = findBack([e], ['boiler code']);
  assert.ok(said === 'short' && /^….*the boiler code is 77.*…$/.test(answer) && answer.length === LOOK_BACK.part + 2);
  const [late] = findBack([{ ...e, answer: `boiler ${long} the code 99 of the cellar` }], ['code cellar']);
  assert.ok(late.answer.startsWith('…') && late.answer.endsWith('code 99 of the cellar'), 'where most of them are');
  const early = `${'apple '.repeat(300)}${'hm '.repeat(2000)}${'pear '.repeat(300)}${'hm '.repeat(2000)}`;
  const [both] = findBack([{ ...e, answer: `${early}an apple and a pear at last` }], ['apple pear']);
  assert.ok(both.answer.endsWith('an apple and a pear at last'), 'however often each stands alone before');
  const [day] = findBack([e], ['2026-12-07']);
  assert.ok(day.answer.startsWith('hm hm') && day.answer.endsWith('…'), 'by its day only: the beginning');
  const two = [0, 1, 2].map((i) => ({ ...e, said: long, answer: `${long}${i}` }));
  assert.deepEqual(findBack(two, ['boiler']).length, 1, 'no more than fits');
});
