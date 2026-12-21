import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkPersona } from '../src/managed/persona.js';

const D = 'Helps with grants';
const bad = (name, reason, opts, description = D) => {
  const r = checkPersona({ name, description }, opts);
  assert.equal(r.ok, false, `${JSON.stringify(name)} should be refused`);
  assert.equal(r.reason, reason, JSON.stringify(name));
};

test('persona: ordinary names pass, trimmed and keyed', () => {
  for (const name of ['Mira', 'Grant helper', 'Ünal Çelik', '小林さん', 'Mira 2']) {
    const r = checkPersona({ name: ` ${name} `, description: ` ${D} ` });
    assert.equal(r.ok, true, name);
    assert.equal(r.name, name);
    assert.equal(r.description, D);
    assert.ok(r.nameKey.length > 0);
  }
  assert.equal(checkPersona({ name: 'Mira', description: D }).nameKey, checkPersona({ name: 'MIRA', description: D }).nameKey);
});

test('persona: empty and length limits count code points after normalization', () => {
  bad('', 'name_empty');
  bad('   ', 'name_empty');
  assert.equal(checkPersona({ name: 'a'.repeat(35), description: D }).ok, true);
  bad('a'.repeat(36), 'name_too_long');
  assert.equal(checkPersona({ name: '😀'.repeat(35), description: D }).ok, false); // unusable, not a length error
  assert.equal(checkPersona({ name: '小'.repeat(35), description: D }).ok, true);
  bad('小'.repeat(36), 'name_too_long');
  bad('Mira', 'description_empty', {}, '');
  assert.equal(checkPersona({ name: 'Mira', description: 'd'.repeat(80) }).ok, true);
  bad('Mira', 'description_too_long', {}, 'd'.repeat(81));
  bad(7, 'name_invalid_type');
  bad('Mira', 'description_invalid_type', {}, null);
});

test('persona: hidden, bidi, zero-width and odd whitespace characters are refused', () => {
  bad('Mi‍ra', 'name_hidden_characters');
  bad('Mi​ra', 'name_hidden_characters');
  bad('Mi‮ra', 'name_hidden_characters');
  bad('Mi⁦ra', 'name_hidden_characters');
  bad('Mi﻿ra', 'name_hidden_characters');
  bad('Mira️', 'name_hidden_characters');
  bad('Mi\u{E0041}ra', 'name_hidden_characters');
  bad('Mi\u0000ra', 'name_hidden_characters');
  bad('Mi\tra', 'name_hidden_characters');
  bad('Miㅤra', 'name_hidden_characters');
  bad('Mira', 'name_hidden_characters');
  bad('Mi\u2028ra', 'name_whitespace');
  bad('Mi͸ra', 'name_hidden_characters');
  bad('Mira', 'description_hidden_characters', {}, 'a‍b');
  bad('Mi  ra', 'name_whitespace');
  bad('Mi  ra', 'name_whitespace');
  assert.equal(checkPersona({ name: 'Mi ra', description: D }).name, 'Mi ra'); // one no-break space becomes a space
});

test('persona: markup characters are refused in names', () => {
  for (const c of ['<', '>', '&', '@', '#', '|', '`']) bad(`Mi${c}ra`, 'name_reserved_characters');
  bad('<@U123>', 'name_reserved_characters');
  bad('Mira', 'description_reserved_characters', {}, 'ping <!channel>');
});

test('persona: reserved words by width, case, script and spacing', () => {
  for (const name of ['Admin', 'ADMIN', 'admin', 'Ａｄｍｉｎ', 'a d m i n', 'A-d.m_i n', 'slаckbot', 'Slackbot', 'sІack', 'supp0rt', 'Supp0rt Team',
    'Archie', 'Αrchie', 'Security', 'Mira Official', 'The Admin', 'Help!', 'Sys7em', 'sуstem', 'systern', 'ad min', 's l a c k b o t', 'ĀDMIN', 'admln']) {
    bad(name, 'name_reserved');
  }
});

test('persona: caller reserved and existing names compare by skeleton', () => {
  bad('Grant helper', 'name_reserved', { reserved: ['grant'] });
  bad('GRANT', 'name_reserved', { reserved: ['Grant'] });
  bad('Mira', 'name_taken', { existingNames: ['Mira'] });
  bad('M1ra', 'name_taken', { existingNames: ['Mira'] });
  bad('Мira', 'name_taken', { existingNames: ['Mira'] }); // Cyrillic M
  bad('m i r a', 'name_taken', { existingNames: ['Mira'] });
  assert.equal(checkPersona({ name: 'Mira Two', description: D }, { existingNames: ['Mira'] }).ok, true);
  assert.equal(checkPersona({ name: 'Grant helper', description: D }, { reserved: ['slackbot'] }).ok, true);
});

test('persona: nameKey is stable for lookalikes', () => {
  const key = (name) => checkPersona({ name, description: D }).nameKey;
  assert.equal(key('Mira'), key('Ｍｉｒａ'));
  assert.equal(key('Mira'), key('mi-ra'));
  assert.notEqual(key('Mira'), key('Mara'));
});
