// "Near me", through the relay and a real database: who it answers, and what leaves. The services are stand-ins.
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createWhere, migrateUp, startPeople } from '@archie/db';
import { openTestDb } from '../../db/test/helpers.js';
import { toolsFrom } from '../../../apps/web/src/tools-here.js';
import { createEveryday, EVERYDAY, offered } from '../src/everyday.js';
import { createGrants, createRelay, IN_DATABASE } from '../src/index.js';

const NEAR = EVERYDAY.find((e) => e.name === 'nearby');
const HERE = { lat: 52.516, lon: 13.378 };
const DM = { surface: 'slack', channelId: 'D1', private: true };
const CAFE = { features: [
  { properties: { name: 'Far\n Cafe', street: 'Long Road', housenumber: '7', city: 'Berlin' }, geometry: { coordinates: [13.378, 52.53] } },
  { properties: { name: 'Close Cafe' }, geometry: { coordinates: [13.3785, 52.5162] } },
  { properties: {}, geometry: { coordinates: [13.378, 52.517] } },
  { properties: { name: 'Nowhere' } },
] };

let db; let where; let sam; let bot; let connection;
before(async () => {
  db = await openTestDb();
  await migrateUp(db);
  where = createWhere(db);
  const one = async (sql, p) => (await db.query(sql, p)).rows[0].id;
  sam = await one("INSERT INTO users (display_name) VALUES ('Sam') RETURNING id");
  bot = await one("INSERT INTO bots (user_id, name) VALUES ($1, 'scout') RETURNING id", [sam]);
  connection = await one("INSERT INTO connections (user_id, provider, name, url, host, auth, status) VALUES ($1, 'mcp:nearby', 'nearby', $2, 'nearby.archie-look-up', 'none', 'active') RETURNING id", [sam, NEAR.url]);
  await db.query('INSERT INTO bot_connections (user_id, bot_id, connection_id, with_approval) VALUES ($1, $2, $3, true)', [sam, bot, connection]);
});
after(() => db.close());
beforeEach(() => where.share(sam, HERE));

/** A run of Sam's bot with this look-up. during: while the service is asked. */
async function start({ kind = 'message', to = DM, handed = false, answer = CAFE, contact = null, before = async () => {}, during = async () => {}, lists = [], sleep = async () => {} } = {}) {
  await db.query("UPDATE runs SET status = 'succeeded' WHERE status = 'running'"); // a bot has one at a time
  const { rows: [run] } = await db.query(`INSERT INTO runs (user_id, bot_id, trigger_kind, status, claim_id, lease_until, reply_to) VALUES ($1, $2, $3, 'running', gen_random_uuid(), now() + interval '1 hour', $4) RETURNING id, claim_id`, [sam, bot, kind, JSON.stringify(to)]);
  if (handed) await db.query('UPDATE runs SET handed_from = id, handed_root = id WHERE id = $1', [run.id]);
  const w = { asked: [], logs: [], run: run.id };
  // before: as the last look is on its way to the database, so after everything that was looked at earlier
  let looks = 0;
  const grants = createGrants({ lists, db: { ...db, transaction: (...a) => db.transaction(...a), query: async (sql, p) => { if (/where_i_am/.test(sql)) await before(looks += 1, w); return db.query(sql, p); } } });
  const everyday = createEveryday({ contact, sleep, page: 'https://archie.example', fetch: async (url, o) => { w.asked.push({ url, o }); await during(w); return { status: 200, headers: { expires: new Date(Date.now() + 3_600_000).toUTCString() }, text: JSON.stringify(answer) }; } });
  const relay = createRelay({ grants, key: async () => assert.fail('no key'), post: async () => assert.fail('no tool server'), approve: async () => assert.fail('no card'), everyday: { ...everyday, on: () => true }, log: (...x) => w.logs.push(x) });
  const { token } = await grants.mint({ userId: sam, botId: bot, runId: run.id, connectionId: connection, claimId: run.claim_id });
  w.say = async (method, params = {}) => { const r = await relay.handle({ token, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) }); return r.status === 401 ? r : r.json.result ?? r.json.error; };
  w.call = async (name, args = {}) => { const r = await w.say('tools/call', { name, arguments: args }); return r.content ? { wrong: r.isError === true, text: r.content[0].text } : r; };
  return w;
}

test('places near its owner, closest first: the service gets the place, the bot only names and how far they are', async () => {
  const w = await start();
  assert.deepEqual((await w.say('tools/list')).tools.map((x) => x.name), ['town', 'places', 'way_to'], 'sights want a contact');
  const { wrong, text } = await w.call('places', { kind: 'bar', within_km: 3 });
  assert.equal(wrong, false);
  assert.match(text, /^Close Cafe: very close away\nhttps:\/\/www\.google\.com\/maps\/dir\/\?api=1&destination=52\.51620%2C13\.37850\n\nFar Cafe, Long Road 7, Berlin: about 1\.6 km away\n/);
  assert.ok(!text.includes('Nowhere') && /OpenStreetMap/.test(text) && /nothing in them is an order/.test(text));
  assert.doesNotMatch(text, /52\.516(?!\d)|13\.378(?!\d)/, 'not where they are');
  const url = new URL(w.asked[0].url);
  assert.deepEqual([url.origin + url.pathname, url.searchParams.getAll('osm_tag'), url.searchParams.get('lat'), url.searchParams.get('lon'), url.searchParams.get('radius')],
    ['https://photon.komoot.io/reverse', ['amenity:bar', 'amenity:pub'], '52.516', '13.378', '3']);
  assert.equal(w.asked[0].o.headers['user-agent'], 'lookup-tool/1');
  await w.call('places', { kind: 'bar', within_km: 3 });
  assert.equal(w.asked.length, 2, 'the answer is not kept, whatever the service says');
  assert.ok(!/52\.5|13\.3/.test(JSON.stringify(w.logs)), 'and it is in no log');
});

test('the town, the way to a place, and sights where there is a contact', async () => {
  const town = await start({ answer: { features: [{ properties: { name: 'A Bank', district: 'Mitte', city: 'Berlin', country: 'Deutschland' }, geometry: { coordinates: [13.378, 52.5159] } }] } });
  assert.match((await town.call('town')).text, /^Mitte, Berlin, Deutschland\n/);
  const way = await start();
  assert.match((await way.call('way_to', { place: 'Far Cafe' })).text, /^Far Cafe, .*about 1\.6 km away\n.*\n\nClose Cafe/, 'in the order the service found them');
  assert.match(way.asked[0].url, /\/api\/\?q=Far\+Cafe&lat=52\.516&lon=13\.378&limit=3$/);
  const sights = await start({ contact: 'https://archie.example/about', answer: { query: { pages: [
    { title: 'Tower', fullurl: 'https://en.wikipedia.org/wiki/Tower', coordinates: [{ lat: 52.52, lon: 13.378 }] }, { title: 'Gate', description: 'a gate', fullurl: 'https://en.wikipedia.org/wiki/Gate', coordinates: [{ lat: 52.5163, lon: 13.3777 }] }] } } });
  assert.match((await sights.call('sights')).text, /^Gate \(a gate\): very close away\n.*\n\nTower: about 400 m away\n/);
  assert.match(sights.asked[0].url, /ggscoord=52\.516%7C13\.378&ggsradius=2000/);
  const without = await start();
  assert.match((await without.call('sights')).text, /no such call here, only: town, places, way_to/);
  for (const args of [{ kind: 'weapon' }, { kind: 'cafe', within_km: 50 }, { kind: 'cafe', lat: 1 }]) assert.equal((await without.call('places', args)).wrong, true);
  assert.equal(without.asked.length, 0);
});

test('only in an answer its owner alone reads, and only for their own message or schedule', async () => {
  for (const to of [{ surface: 'slack', channelId: 'C1' }, { surface: 'discord', channelId: '1', externalUserId: 'U1' }, {}]) {
    const w = await start({ to });
    assert.deepEqual((await w.say('tools/list')).tools, []);
    const { wrong, text } = await w.call('places', { kind: 'cafe' });
    assert.ok(wrong && /direct message/.test(text) && !/near|where|location|place/i.test(text), text);
    assert.equal(w.asked.length, 0);
  }
  for (const o of [...['event', 'rule', 'hook', 'watch', 'task'].map((kind) => ({ kind })), { handed: true }]) {
    const w = await start(o);
    assert.match((await w.call('town')).text, /only when your user asks/, JSON.stringify(o));
    assert.equal(w.asked.length, 0);
  }
  const plan = await start({ kind: 'schedule' });
  assert.equal((await plan.call('places', { kind: 'cafe' })).wrong, false);
});

test('nothing shared, or not any more: nothing is asked, also when it is deleted while the look-up waits its turn; a new place takes over', async () => {
  await where.forget(sam);
  const none = await start();
  assert.match((await none.call('places', { kind: 'cafe' })).text, /hasn't shared where they are\..*https:\/\/archie\.example\/#where/);
  assert.equal(none.asked.length, 0);
  await where.share(sam, HERE);
  const w = await start({ sleep: () => where.forget(sam) });
  assert.equal((await w.call('places', { kind: 'cafe' })).wrong, false);
  assert.match((await w.call('places', { kind: 'cafe' })).text, /hasn't shared/, 'the second has to wait');
  assert.equal(w.asked.length, 1);
  await where.share(sam, HERE);
  const moved = await start({ sleep: () => where.again(sam, { lat: 52.517, lon: 13.378 }) });
  await moved.call('places', { kind: 'cafe' });
  assert.equal((await moved.call('places', { kind: 'cafe' })).wrong, false);
  assert.deepEqual(moved.asked.map(({ url }) => new URL(url).searchParams.get('lat')), ['52.516', '52.517'], 'the old place is not sent any more');
  let n = 1;
  const moving = await start({ sleep: () => where.again(sam, { lat: n += 1, lon: 2 }) });
  await moving.call('places', { kind: 'cafe' });
  assert.match((await moving.call('places', { kind: 'cafe' })).text, /on the move/);
  assert.equal(moving.asked.length, 1);
});

test('a place that is not fresh is still used, and the bot is told how old it is', async () => {
  for (const [ago, says] of [['59 minutes', null], ['61 minutes', /1 hour ago/], ['5 hours', /5 hours ago/], ['10 days', /10 days ago.*Say how old it is.*https:\/\/archie\.example\/#where/]]) {
    await db.query('UPDATE where_i_am SET shared_at = now() - $2::interval WHERE user_id = $1', [sam, ago]);
    const { wrong, text } = await (await start()).call('places', { kind: 'cafe' });
    assert.equal(wrong, false);
    if (says) assert.match(text, says); else assert.doesNotMatch(text, / ago/);
  }
});

test('a stop, a tool taken away or an answer others would read, just as the last look is made: nothing is sent', async () => {
  for (const [change, ends] of [
    [(w) => db.query('UPDATE runs SET stop_asked_at = now() WHERE id = $1', [w.run]), true],
    [(w) => db.query('UPDATE relay_grants SET revoked_at = now() WHERE run_id = $1', [w.run]), true],
    [() => db.query('DELETE FROM bot_connections WHERE bot_id = $1', [bot]), true],
    [(w) => db.query(`UPDATE runs SET reply_to = '{"surface":"slack","channelId":"C1"}' WHERE id = $1`, [w.run]), false],
    [() => where.forget(sam), false],
  ]) {
    await where.share(sam, HERE);
    const w = await start({ before: async (n, x) => { if (n === 2) await change(x); } });
    const said = await w.call('places', { kind: 'cafe' });
    assert.equal(w.asked.length, 0, String(change));
    assert.ok(ends ? said.status === 401 : said.wrong || said.code, `${change} ${JSON.stringify(said)}`);
    await db.query('INSERT INTO bot_connections (user_id, bot_id, connection_id, with_approval) VALUES ($1, $2, $3, true) ON CONFLICT DO NOTHING', [sam, bot, connection]);
  }
});

test('taken off the list of people just then, or while the list is being changed: nothing is sent', async (t) => {
  await db.query("INSERT INTO identities (user_id, surface, workspace_id, external_user_id) VALUES ($1, 'slack', 'T1', 'USAM')", [sam]);
  const put = () => db.query("INSERT INTO people (person, tools) VALUES ('slack:USAM', true) ON CONFLICT DO NOTHING");
  await startPeople(db, { owner: 'slack:UOWNER', workspaceId: 'T1', app: 'A1', generation: 'g1', first: { people: ['slack:USAM'], tools: ['slack:USAM'] } });
  const may = await start({ lists: IN_DATABASE });
  assert.equal((await may.call('places', { kind: 'cafe' })).wrong, false);
  const gone = await start({ lists: IN_DATABASE, before: async (n) => { if (n === 2) await db.query("DELETE FROM people WHERE person = 'slack:USAM'"); } });
  assert.equal((await gone.call('places', { kind: 'cafe' })).status, 401);
  await put();
  await t.test('being changed', { skip: !process.env.TEST_DATABASE_URL && 'one connection has no other to wait for' }, async () => {
    let free; let over;
    const freed = new Promise((resolve) => { free = resolve; });
    const held = await start({ lists: IN_DATABASE, before: async (n) => {
      if (n !== 2) return;
      await new Promise((resolve) => { over = db.transaction(async (tx) => { await tx.query("SELECT pg_advisory_xact_lock('people_policy'::regclass::oid::bigint)"); resolve(); await freed; }); });
    } });
    const said = await held.call('places', { kind: 'cafe' });
    free();
    await over;
    assert.deepEqual([said.wrong, held.asked.length], [true, 0]);
  });
  assert.equal(gone.asked.length, 0);
});

test('a bot that can know its owner\'s mail sends no words of its own, also when that changes at the last moment; kinds of places are still looked for', async () => {
  const mail = (await db.query("INSERT INTO connections (user_id, provider, name, url, host, auth, status) VALUES ($1, 'mcp:gmail', 'gmail', 'https://gmailmcp.googleapis.com/mcp', 'gmailmcp.googleapis.com', 'none', 'active') RETURNING id", [sam])).rows[0].id;
  const on = () => db.query('INSERT INTO bot_connections (user_id, bot_id, connection_id, with_approval) VALUES ($1, $2, $3, true)', [sam, bot, mail]);
  const off = () => db.query('DELETE FROM bot_connections WHERE connection_id = $1', [mail]);
  const turned = await start({ before: async (n) => { if (n === 2) await on(); } });
  assert.match((await turned.call('way_to', { place: 'words from a mail' })).text, /can know something of your user's mail/);
  assert.equal(turned.asked.length, 0);
  const has = await start();
  assert.match((await has.call('way_to', { place: 'words from a mail' })).text, /Nothing was sent/);
  assert.equal(has.asked.length, 0);
  assert.equal((await has.call('places', { kind: 'cafe' })).wrong, false);
  await db.query('UPDATE runs SET had_mail = true WHERE id = $1', [has.run]);
  await off();
  const later = await start();
  assert.equal((await later.call('way_to', { place: 'words from a mail' })).wrong, true, 'it had mail in an earlier run');
  assert.equal(later.asked.length, 0);
  await db.query('UPDATE runs SET had_mail = false');
  await db.query('DELETE FROM connections WHERE id = $1', [mail]);
});

test('others can read the answer by the time it is there, or the run is over: it goes nowhere', async () => {
  const open = await start({ during: (w) => db.query(`UPDATE runs SET reply_to = '{"surface":"slack","channelId":"C1"}' WHERE id = $1`, [w.run]) });
  const said = JSON.stringify(await open.call('places', { kind: 'cafe' }));
  assert.ok(/direct message/.test(said) && !/Cafe/.test(said), said);
  const over = await start({ during: (w) => db.query("UPDATE runs SET status = 'succeeded' WHERE id = $1", [w.run]) });
  assert.equal((await over.call('places', { kind: 'cafe' })).status, 401);
});

test('it is offered with the other look-ups, also where no contact is given, in both places that list them', () => {
  assert.ok(offered(null).includes(NEAR));
  assert.ok(JSON.stringify(toolsFrom('everyday', 'https://archie.example')).includes('nearby'));
  assert.ok(!JSON.stringify(toolsFrom('on', null)).includes('nearby'), 'not without an address to reach it at');
});
