import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { load } from './support.js';

const { skip, mod: { checkPersona } } = await load('persona');
const check = (name, extra, options) => checkPersona({ name, description: 'Helps with grants', ...extra }, options);
const refused = (name, why = name, extra, options) => {
  const r = check(name, extra, options);
  assert.equal(r.ok, false, `should refuse ${JSON.stringify(why)}`);
  assert.equal(typeof r.reason, 'string');
};

describe('slack managed: persona names', { skip }, () => {
  test('ordinary unprefixed names pass', () => {
    for (const n of ['Mira', 'Grant helper', 'Zoë', 'Ops Buddy 2', 'Juno']) assert.equal(check(n).ok, true, n);
  });
  test('length is 35 code points, not UTF-16 units', () => {
    assert.equal(check('q'.repeat(35)).ok, true);
    refused('q'.repeat(36));
    assert.equal(check('𠜎'.repeat(35)).ok, true, 'astral letters count once');
    refused('');
    refused('   ');
  });
  test('invisible, format and control characters are refused anywhere', () => {
    for (const cp of [0x200b, 0x200d, 0x2060, 0xfeff, 0x202e, 0x2066, 0x00ad, 0xfe0f, 0xe0061, 0x0007, 0x180e, 0x034f, 0x115f, 0x3164, 0x2800]) {
      refused(`Mi${String.fromCodePoint(cp)}ra`, `U+${cp.toString(16)}`);
    }
  });
  test('line breaks and odd white space do not get through', () => {
    for (const n of ['Mi\nra', 'Mi\tra', 'Mi ra', 'Grant  helper']) refused(n);
  });
  test('reserved and look-alike names are refused', () => {
    for (const n of ['Admin', 'ADMIN', 'a d m i n', 'a.d.m.i.n', 'a_d-min', 'supp0rt', 'ｓｌａｃｋｂｏｔ', 'slаckbot' /* Cyrillic а */,
      'Аrchie' /* Cyrillic А */, 'ΑRCHIE' /* Greek Α */, 'archíe', 'Archíe', 'Arch1e', 'Security team', 'IT Support', 'here', '𝐀𝐝𝐦𝐢𝐧']) refused(n);
  });
  test('mention and markup characters are refused', () => {
    for (const n of ['a<b', 'a>b', 'a&b', '@mira', '#mira', 'mi|ra', 'mi`ra']) refused(n);
  });
  test('an existing name cannot be taken by a look-alike', () => {
    for (const n of ['Mira', 'mira', 'M i r a', 'Mіra' /* Cyrillic і */, 'M1ra']) refused(n, n, {}, { existingNames: ['Mira'] });
    assert.equal(check('Juno', {}, { existingNames: ['Mira'], reserved: ['Acme'] }).ok, true, 'another name still passes');
    refused('Acme', 'a caller\'s reserved name', {}, { reserved: ['Acme'] });
  });
  test('the description is bounded and cannot hide text', () => {
    assert.equal(check('Mira', { description: 'd'.repeat(80) }).ok, true, '80 is allowed');
    refused('Mira', 'long description', { description: 'd'.repeat(81) });
    refused('Mira', 'bidi in description', { description: 'safe ‮ txt' });
  });
});
