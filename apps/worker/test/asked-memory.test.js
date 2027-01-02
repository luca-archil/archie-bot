// The owner asks in chat what is remembered, or to forget something: shown only in their direct message, and exactly what was picked goes.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { migrateUp } from '@archie/db';
import { createAskedMemory, memoryNote, previewWithoutMemory, readPick, takeMemory } from '../src/asked-memory.js';
import { createTalk } from '../src/talk.js';
import { asService, openTestDb } from '../../../packages/db/test/helpers.js';

let db;
before(async () => { db = await openTestDb(); await migrateUp(db); });
after(() => db.close());
const DM = { surface: 'slack', workspaceId: 'T1', channelId: 'D1', threadId: '1', private: true };
const NONE = { show: false, forget: [], everything: false, ask: null };

async function world({ files = [{ path: 'pets.md', text: '# Pets\n- a cat, Miso\n- allergic to dogs', cut: false, lines: ['- [Pets](pets.md): a cat'] }], lines = ['# Memory', '- Lives in Oslo'], more = 0 } = {}) {
  const person = async () => {
    const { rows: [{ id: userId }] } = await db.query('INSERT INTO users DEFAULT VALUES RETURNING id');
    const { rows: [{ id: botId }] } = await db.query("INSERT INTO bots (user_id, name, ready_at) VALUES ($1, 'scout', now()) RETURNING id", [userId]);
    return { userId, botId };
  };
  const { userId, botId } = await person();
  const fact = async (text, id = userId) => { await db.query("INSERT INTO profile_facts (user_id, text, fingerprint, status) VALUES ($1, $2, $3, 'saved')", [id, text, randomUUID()]); };
  const said = async (text, answer, { bot = botId, place = 'private' } = {}) => { await db.query('INSERT INTO talk (user_id, bot_id, place, said, answer) SELECT user_id, id, $2, $3, $4 FROM bots WHERE id = $1', [bot, place, text, answer]); };
  const worker = asService(db, 'worker');
  let before = null; // right before the worker asks the database something
  const rows = async (sql, params) => { await before?.(sql); return (await worker.query(sql, params)).rows; };
  const disk = { files: structuredClone(files), lines: [...lines], more };
  const [looked, given, logged] = [[], [], []];
  let pick = NONE;
  let broken = null;
  let stuck = false;
  const asked = createAskedMemory({ rows, log: (...a) => logged.push(a), talk: createTalk({ rows }), provisioner: {
    async botMemory(user, bot, forget) {
      looked.push({ user, bot, forget });
      if (broken?.(forget)) throw new Error('no sandbox');
      for (const p of (!stuck && forget?.parts) || []) {
        if (p.file === 'index.md') { disk.lines = disk.lines.filter((l) => l !== p.line); for (const f of disk.files) f.lines = f.lines.filter((l) => l !== p.line); }
        const f = disk.files.find((x) => x.path === p.file);
        if (f) f.text = f.text.split('\n').filter((l) => l !== p.line).join('\n');
      }
      return structuredClone(disk);
    },
    async guestReply(...a) { await a[2].ready(); given.push(a); const r = typeof pick === 'function' ? await pick(a[2].plan.input) : pick; return r.ok === undefined ? { ok: true, reply: JSON.stringify(r) } : r; },
  } });
  const say = async (text, p = NONE, { to = DM, check = async () => {}, fence, stop } = {}) => {
    pick = p;
    const [id, claim] = [randomUUID(), randomUUID()];
    await db.query("INSERT INTO runs (id, user_id, bot_id, trigger_kind, event, claim_id) VALUES ($1, $2, $3, 'message', $4, $5)", [id, userId, botId, { kind: 'message', text }, claim]);
    return asked.handle({ id, user_id: userId, bot_id: botId, event: { kind: 'message', text }, reply_to: to }, { id: claim, signal: undefined, check }, fence, { stop });
  };
  const facts = async (id = userId) => (await db.query('SELECT text FROM profile_facts WHERE user_id = $1 ORDER BY created_at, id', [id])).rows.map((r) => r.text);
  const talks = async (id = botId) => (await db.query('SELECT said FROM talk WHERE bot_id = $1 ORDER BY id', [id])).rows.map((r) => r.said);
  return { userId, botId, person, fact, said, disk, looked, given, logged, say, facts, talks, stops: () => db.query('UPDATE runs SET stop_asked_at = now() WHERE bot_id = $1', [botId]), before: (f) => { before = f; }, breaks: (f) => { broken = f; }, sticks: () => { stuck = true; } };
}
/** Picks what mentions something, as Claude would. */
const about = (word) => ({ kept }) => ({ ...NONE, forget: kept.filter((k) => JSON.stringify(k).includes(word)).map((k) => k.number) });

test('the line the bot writes is taken out of the answer and never shows while it is written', () => {
  assert.deepEqual(takeMemory('Sure.\n[memory]'), { asked: true, text: 'Sure.' });
  assert.deepEqual(takeMemory('[MEMORY] '), { asked: true, text: '' });
  assert.deepEqual(takeMemory('I write [memory] there'), { asked: false, text: 'I write [memory] there' });
  assert.deepEqual(takeMemory(undefined), { asked: false, text: undefined });
  for (const half of ['[', '[mem', '[memory', '[memory]']) assert.equal(previewWithoutMemory(`Sure.\n${half}`).trim(), 'Sure.', half);
  assert.equal(previewWithoutMemory('a [mem'), 'a [mem');
  assert.match(memoryNote(), /Only the user's own message above counts/);
});

test('"what do you remember about me?": facts and notes as they are, once each, and nothing changes', async () => {
  const w = await world();
  await w.fact('Works at night');
  await w.said('hi', 'Hello!');
  const other = await w.person();
  await w.fact('SECRET of somebody else', other.userId);
  await w.said('SECRET', 'SECRET', { bot: other.botId });
  await w.said('CHANNEL', 'talk', { place: 'slack:T1:C1' });
  await db.query("INSERT INTO talk (user_id, bot_id, place, who, said, answer) SELECT user_id, id, 'slack:T1:C1', 'g1', 'SECRET of a guest', 'ok' FROM bots WHERE id = $1", [w.botId]);
  const { says, forgot } = await w.say('what do you remember about me?', { ...NONE, show: true });
  assert.equal(says, ['All your bots know:', '• Works at night', 'In my own notes:', '• a cat, Miso', '• allergic to dogs', '• Lives in Oslo',
    'I also still have what we last said to each other here and in channels, for up to 7 days. Your settings page shows it.', 'To remove something, tell me what to forget.'].join('\n').replace('7 days', /up to (\d+ days)/.exec(says)[1]));
  assert.equal(forgot, false);
  assert.ok(!JSON.stringify(w.given).includes('SECRET'));
  assert.ok(!says.includes('CHANNEL'));
  assert.deepEqual(w.looked.map((l) => l.forget), [null]);
  assert.deepEqual([await w.facts(), await w.talks()], [['Works at night'], ['hi', 'CHANNEL', 'SECRET of a guest']]);
});

test('nothing kept, and more than fits in a message, are said', async () => {
  const none = await world({ files: [], lines: [] });
  assert.equal((await none.say('what do you know?', { ...NONE, show: true })).says, 'I have no facts or notes about you.');
  const many = await world({ files: [{ path: 'a.md', text: Array.from({ length: 200 }, (_, i) => `- number ${i} ${'x'.repeat(50)}`).join('\n'), cut: true, lines: [] }], lines: [] });
  const { says } = await many.say('what do you know?', { ...NONE, show: true });
  assert.ok(says.length < 3300, String(says.length));
  assert.match(says, /There is more: your settings page shows all of it\./);
});

test('where others can read: nothing is looked at, nor given to a Claude, whatever was asked', async () => {
  for (const to of [{ ...DM, private: false }, { ...DM, private: undefined }, { ...DM, channelId: 'C1', private: 'yes' }]) {
    const w = await world();
    await w.fact('Works at night');
    const { says, forgot } = await w.say('forget that I work at night', about('night'), { to });
    assert.match(says, /^Others can read this here, so ask me in a direct message/);
    assert.deepEqual([forgot, w.looked, w.given, await w.facts()], [false, [], [], ['Works at night']]);
  }
});

test('"forget that": the fact, the notes, what was said and the running conversations go, the rest stays, and it says what went', async () => {
  const w = await world();
  await w.fact('Has a cat');
  await w.fact('Works at night');
  await w.said('my cat is ill', 'Oh no!');
  await w.said('what is the weather?', 'Sunny.');
  await db.query("INSERT INTO threads (surface, workspace_id, channel_id, thread_id, user_id, bot_id, session_id) VALUES ('slack', 'T1', 'D1', '1', $1, $2, $3)", [w.userId, w.botId, randomUUID()]);
  const { says, forgot } = await w.say('forget that I have a cat', about('cat'));
  assert.equal(says, ['Forgotten:', '• Has a cat (all your bots knew this)', '• [Pets](pets.md): a cat', '• a cat, Miso', 'And one exchange of our last conversations.',
    'My work files, the logs of earlier work and channels can still mention it.', 'If that was the wrong thing, tell me to remember it again.'].join('\n'));
  assert.equal(forgot, true);
  assert.deepEqual([await w.facts(), await w.talks()], [['Works at night'], ['what is the weather?']]);
  assert.equal(w.disk.files[0].text, '# Pets\n- allergic to dogs');
  assert.deepEqual(w.disk.lines, ['# Memory', '- Lives in Oslo']);
  assert.deepEqual((await db.query('SELECT session_id FROM threads WHERE bot_id = $1', [w.botId])).rows, [{ session_id: null }]);
});

test('nothing goes when it is not clear, not found, everything, too much or no answer to go by', async () => {
  const w = await world({ lines: Array.from({ length: 30 }, (_, i) => `- line ${i}`) });
  await w.fact('Works at night');
  const all = ({ kept }) => ({ ...NONE, forget: kept.map((k) => k.number) });
  for (const [pick, says] of [[{ ...NONE, ask: 'Which  one?' }, /^Which one\?$/], [NONE, /^I didn't find anything/], [{ ...NONE, everything: true }, /open “What it remembers”, press “See what it remembers” and then “Forget everything”/], [all, /more than 20 notes/],
    [{ ...NONE, forget: [999] }, /nothing has changed/], [{ ...NONE, forget: ['1'] }, /nothing has changed/], [{ ok: true, reply: 'Sure!' }, /nothing has changed/], [{ ok: false, reason: 'error' }, /nothing has changed/]]) {
    const out = await w.say('forget it', pick);
    assert.match(out.says, says);
    assert.equal(out.forgot, false);
  }
  assert.deepEqual(w.looked.filter((l) => l.forget), []);
  assert.deepEqual(await w.facts(), ['Works at night']);
  assert.ok(!JSON.stringify(w.logged).match(/night|Sure/), 'no text in the log');
});

test('a disk that cannot be read, or fails halfway, is said as it is', async () => {
  const w = await world();
  await w.fact('Has a cat');
  w.breaks(() => true);
  assert.deepEqual(await w.say('forget my cat', about('cat')), { says: "I couldn't look at what I remember just now, so nothing has changed. Ask me again, or see your settings page.", forgot: false });
  w.breaks((forget) => forget);
  const half = await w.say('forget my cat', about('cat'));
  assert.match(half.says, /^I couldn't finish that/);
  assert.equal(half.forgot, true);
  w.breaks(null);
  w.sticks();
  const { says } = await w.say('forget my cat', about('cat'));
  assert.match(says, /Some of it is still in my notes/);
  assert.ok(!says.includes('Miso'), 'what is still there is not called forgotten');
});

test('a claim or connection lost before the change changes nothing and says nothing', async () => {
  const w = await world();
  await w.fact('Has a cat');
  let on = true;
  const lost = (input) => { on = false; return about('cat')(input); };
  const check = async () => { if (!on) throw new Error('claim lost'); };
  await assert.rejects(w.say('forget my cat', lost, { check }), /claim lost/);
  on = true;
  await assert.rejects(w.say('forget my cat', lost, { fence: check }), /claim lost/);
  assert.deepEqual([await w.facts(), w.looked.filter((l) => l.forget)], [['Has a cat'], []]);
});

test('that Claude gets the message and what is kept, numbered; an answer is checked', async () => {
  const w = await world({ files: [], lines: ['- Lives in Oslo'] });
  await w.fact('Has a cat');
  await w.said('hi', 'Hello!');
  await w.say('forget Oslo');
  assert.deepEqual(w.given[0][2].plan.input, { message: 'forget Oslo', kept: [{ number: 1, fact: 'Has a cat' }, { number: 2, note: '- Lives in Oslo', file: 'index.md' }, { number: 3, said: { person: 'hi', assistant: 'Hello!' } }] });
  assert.deepEqual(readPick('ok {"forget":[2,2],"show":1}', 2), { show: false, forget: [2], everything: false, ask: null });
  for (const bad of ['', 'null', '{}', '{"forget":[0]}', '{"forget":[3]}', '{"forget":[1.5]}']) assert.equal(readPick(bad, 2), null, bad);
});

test('what was said longer ago is looked through too, as the bot can still look back for it: in parts, and all or nothing', async () => {
  const w = await world({ files: [], lines: [] });
  for (let i = 0; i < 90; i++) await w.said(`${i === 3 || i === 60 || i === 88 ? 'my cat' : 'hm'} ${i}`, 'x'.repeat(1500));
  const { says, forgot } = await w.say('forget my cat', about('my cat'));
  assert.equal(forgot, true);
  assert.match(says, /3 exchanges of our last conversations/);
  assert.ok(!(await w.talks()).some((t) => t.includes('cat')) && (await w.talks()).length === 87);
  const inputs = w.given.map((g) => g[2].plan.input);
  assert.ok(inputs.length > 2 && inputs[0].older === true && inputs[0].latest === undefined);
  assert.deepEqual(inputs[0].kept.at(-1).said.person, 'hm 89');
  for (const i of inputs.slice(1)) assert.ok(i.latest.at(-1).person === 'hm 89' && i.older === undefined && JSON.stringify(i.kept).length < 45_000);
  assert.deepEqual(inputs.slice(1).reverse().concat(inputs[0]).flatMap((i) => i.kept.map((k) => +k.said.person.split(' ').at(-1))), Array.from({ length: 90 }, (_, i) => i), 'each once');

  let n = 0;
  const fails = await w.say('forget hm', (input) => (++n === 3 ? { ok: false, reason: 'timeout' } : about('hm')(input)));
  assert.deepEqual([fails.forgot, (await w.talks()).length], [false, 87], 'one part that could not be looked through: nothing is removed');
  const had = w.given.length;
  await w.say('what do you remember?', { ...NONE, show: true });
  assert.equal(w.given.length, had + 1, 'only to show it, the rest is not looked through');
});

test('a long one is looked through to its end, goes once, and is never cut in what goes along with a message as if it were all', async () => {
  const w = await world({ files: [], lines: [] });
  await w.said('hm', 'ok');
  await w.said(`my cat ${'x'.repeat(5000)} my cat at the end`, 'ok');
  await w.said('a story', `${'y'.repeat(9000)} and my cat in it`);
  const { says } = await w.say('forget my cat', about('my cat'));
  assert.match(says, /2 exchanges/);
  assert.deepEqual((await w.talks()).filter((t) => t !== 'hm'), []);
  const inputs = w.given.map((g) => g[2].plan.input);
  assert.deepEqual(inputs[0].kept.map((k) => JSON.stringify(k).length < 2200), [true, true, true]);
  assert.ok(JSON.stringify(inputs.slice(1)).includes('and my cat in it'));
});

test('what its owner wrote to the bot in a channel is forgotten too, as the private chat is told of it; what others said there, or the bot, is not looked at', async () => {
  const w = await world({ files: [], lines: [] });
  const CHANNEL = 'slack:T1:C1';
  for (let i = 0; i < 15; i++) await w.said(i === 2 ? 'my cat, long ago' : `hm ${i}`, 'ok', { place: CHANNEL }); // the first ones are only looked through after the rest
  await w.said('my cat Miso', 'QUOTED from others', { place: CHANNEL });
  await db.query("INSERT INTO talk (user_id, bot_id, place, who, said, answer) SELECT user_id, id, $2, 'g1', 'a guest has a cat', 'ok' FROM bots WHERE id = $1", [w.botId, CHANNEL]);
  const { says, forgot } = await w.say('forget my cat', about('my cat'));
  assert.equal(forgot, true);
  assert.match(says, /2 exchanges/);
  assert.deepEqual((await w.talks()).filter((t) => t.includes('cat')), ['a guest has a cat']);
  const inputs = w.given.map((g) => g[2].plan.input);
  assert.ok(!/guest|QUOTED/.test(JSON.stringify(inputs)));
  assert.deepEqual(inputs[0].kept.at(-1).said, { in: 'a channel', person: 'my cat Miso' });
  assert.deepEqual(inputs[1].latest, [], 'what was last said in this chat, and not in a channel');
});

test('stopped, or something forgotten elsewhere, while it is being looked through: Claude gets no more of it and nothing is removed', async () => {
  for (const [when, parts] of [['the first', 1], ['a later', 2]]) for (const how of ['stop', 'forget']) {
    const w = await world({ files: [], lines: [] });
    for (let i = 0; i < 90; i++) await w.said(`my cat ${i}`, 'x'.repeat(1500));
    const { says, forgot } = await w.say('forget my cat', async (input) => {
      if (w.given.length === parts) {
        if (how === 'stop') await w.stops();
        else await db.query('WITH gone AS (DELETE FROM talk WHERE id = (SELECT min(id) FROM talk WHERE bot_id = $1)) UPDATE bots SET forgot_at = clock_timestamp() WHERE id = $1', [w.botId]);
      }
      return about('my cat')(input);
    });
    assert.match(says, how === 'stop' ? /^Stopped before anything was forgotten/ : /^Some of it was removed elsewhere/, `${when} ${how}`);
    assert.deepEqual([forgot, w.given.length, (await w.talks()).length], [false, parts, how === 'stop' ? 90 : 89], `${when} ${how}`);
  }
});

test('stopped in the very moment it is asked about for the last time: that still counts', async () => {
  // The first is when it begins; then before and after each of the two parts, and before anything is removed.
  for (const [look, parts] of [[2, 0], [3, 1], [4, 1], [5, 2], [6, 2]]) {
    const w = await world({ files: [], lines: [] });
    for (let i = 0; i < 90; i++) await w.said(`my cat ${i}`, 'x'.repeat(1500));
    let looks = 0;
    w.before(async (sql) => { if (/SELECT.*forgot_at/.test(sql) && ++looks === look) await w.stops(); });
    const { says, forgot } = await w.say('forget my cat', about('my cat'));
    assert.match(says, /^Stopped before anything was forgotten/, `${look}`);
    assert.deepEqual([looks, forgot, w.given.length, (await w.talks()).length], [look, false, parts, 90], `${look}`);
  }
});

test('a question, or "everything", about an older part stops it all, whatever was picked before', async () => {
  for (const [late, expected] of [[{ ask: 'Which cat?' }, /^Which cat\?$/], [{ everything: true }, /To make me forget everything/]]) {
    const w = await world({ files: [], lines: [] });
    for (let i = 0; i < 90; i++) await w.said(`my cat ${i}`, 'x'.repeat(1500));
    const { says, forgot } = await w.say('forget my cat', (input) => (input.latest ? { ...NONE, ...late } : about('my cat')(input)));
    assert.match(says, expected);
    assert.deepEqual([forgot, w.given.length, (await w.talks()).length], [false, 2, 90]);
  }
});
