// archie's own look-ups, with stand-ins for the services: what leaves, how often, and what comes back.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { toolName, toolUrl } from '../src/address.js';
import { createEveryday, EVERYDAY, offered, validContact } from '../src/everyday.js';

const CONTACT = 'https://archie.example/about';
const place = { query: { pages: [{ index: 2, title: 'Lisbon, Ohio', fullurl: 'https://en.wikipedia.org/wiki/Lisbon,_Ohio' }, { index: 1, title: 'Lisbon', description: 'Capital of Portugal', extract: 'Lisbon is a city.', fullurl: 'https://en.wikipedia.org/wiki/Lisbon', coordinates: [{ lat: 38.72526, lon: -9.15001, globe: 'earth' }] }] } };
const hour = (time, t, more) => ({ time, data: { instant: { details: { air_temperature: t, wind_speed: 3 } }, ...more } });
const next = (n, symbol_code, precipitation_amount) => ({ [`next_${n}_hours`]: { summary: { symbol_code }, details: { precipitation_amount } } });
const forecast = { properties: { timeseries: [
  hour('2026-12-26T11:00:00Z', 10, { ...next(1, 'cloudy', 0.5), ...next(6, 'rain', 9) }),
  hour('2026-12-26T12:00:00Z', 12, next(6, 'lightrain', 2)),
  hour('2026-12-26T18:00:00Z', 8, next(6, 'clearsky_night', 0)),
  hour('2026-12-27T12:00:00Z', 15, next(6, 'clearsky_day', 0)),
  hour('2026-12-28T12:00:00Z', 1, {}),
] } };

/** answers: from a part of the address to what the service says. */
function start({ answers = {}, contact = CONTACT } = {}) {
  const w = { asked: [], time: Date.parse('2026-12-26T10:00:00Z'), slept: [], checks: 0 };
  const fetch = async (url, o) => {
    w.asked.push({ url, ...o });
    const [, a] = Object.entries(answers).find(([k]) => url.includes(k)) ?? [];
    if (!a) return { status: 404, headers: {}, text: '' };
    const { status = 200, headers = {}, body } = typeof a === 'function' ? a(url) : { body: a };
    return { status, headers, text: typeof body === 'string' ? body : JSON.stringify(body ?? null) };
  };
  w.e = createEveryday({ fetch, contact, now: () => w.time, sleep: async (ms) => { w.slept.push(ms); w.time += ms; } });
  w.do = (tool, name, args, { userId = 'sam', live = async () => { w.checks += 1; } } = {}) => w.e.call({ tool: EVERYDAY.find((x) => x.name === tool), name, args, userId, live });
  return w;
}

test('each look-up is a tool like the others: a name, an address of its own, and what the page says about it', () => {
  assert.equal(new Set(EVERYDAY.map((e) => new URL(e.url).hostname)).size, EVERYDAY.length, 'one for each site');
  for (const e of EVERYDAY) {
    assert.equal(toolName(e.name), e.name);
    assert.equal(toolUrl(e.url).href, e.url, 'an older release can read it: it checks each address again before a run');
    assert.match(new URL(e.url).hostname, /\.(?!xn--)[a-z]+-[a-z-]+$/, 'no server can ever be there: the last part of a real name has a dash only after xn-');
    assert.ok(e.label && e.about && e.sends, e.name);
    for (const c of Object.values(e.calls)) assert.ok(c.description && c.input.additionalProperties === false);
  }
});

test('without a contact the services that want one are not offered or asked, and the others are not told whose archie it is', async () => {
  assert.deepEqual(offered(null).map((e) => e.name), ['books', 'tv', 'currency', 'pages', 'nearby']);
  assert.deepEqual(offered('not a contact').map((e) => e.name), ['books', 'tv', 'currency', 'pages', 'nearby']);
  assert.deepEqual(offered(CONTACT), EVERYDAY.filter((e) => !e.acts));
  assert.deepEqual(offered(null, { ownApps: true }).filter((e) => e.acts).map((e) => e.name), ['discord', 'slack'], 'only where bots can have an app of their own');
  const rate = { '/v2/rate/USD/EUR': { date: '2026-12-25', rate: 0.9 } };
  const without = start({ contact: null, answers: rate });
  const weather = without.e.of({ url: EVERYDAY[0].url, auth: 'none' });
  assert.deepEqual([weather.name, without.e.on(weather)], ['weather', false], 'known, but not offered');
  await without.do('currency', 'convert', { from: 'USD', to: 'EUR' });
  assert.equal(without.asked[0].headers['user-agent'], 'lookup-tool/1');
  const w = start({ answers: rate });
  assert.equal(w.e.on(w.e.of({ url: EVERYDAY[0].url, auth: 'none' })), true);
  assert.equal(w.e.of({ url: EVERYDAY[0].url, auth: 'key' }), null, 'only the one archie put there');
  for (const url of ['https://api.met.no/', 'https://openlibrary.org/']) assert.equal(w.e.of({ url, auth: 'none' }), null, 'a tool somebody connected at the service itself is theirs');
  await w.do('currency', 'convert', { from: 'USD', to: 'EUR' });
  assert.equal(w.asked[0].headers['user-agent'], 'lookup-tool/1', 'nor when there is one');
  const both = start({ answers: { 'wikipedia.org': place, 'api.met.no': forecast } });
  await both.do('weather', 'forecast', { place: 'Lisbon' });
  assert.deepEqual(both.asked.map((a) => a.headers['user-agent']), Array(2).fill(`archie/1 (${CONTACT})`));
});

test('a contact is public, so nothing that could carry a login or a key is one', () => {
  for (const v of ['ops@archie.example', 'https://archie.example', 'https://archie.example/about/us']) assert.equal(validContact(v), true, v);
  for (const v of ['https://sam:pw@archie.example/', 'https://sam@archie.example', 'https://archie.example/?key=1', 'https://archie.example/#key', 'https://archie.example:8443/', 'https://archie.example/a b', 'mailto:ops@archie.example', 'ops@archie.example\r\nx: y', 'sam:pw@archie.example', null]) {
    assert.equal(validContact(v), false, String(v));
  }
});

test('other look-ups never make room by dropping a forecast, and the same place is not asked for again within three hours, also when the answer was no use', async () => {
  for (const body of [forecast, 'no json']) {
    const w = start({ answers: { 'wikipedia.org': place, 'api.met.no': () => ({ body }), 'openlibrary.org': { docs: [{ title: 'A' }] } } });
    const met = () => w.asked.filter((a) => a.url.includes('met.no')).length;
    await w.do('weather', 'forecast', { place: 'Lisbon' });
    for (let i = 0; i < 230; i += 1) await w.do('books', 'search', { query: `q${i}` }, { userId: `u${i}` });
    const again = await w.do('weather', 'forecast', { place: 'Lisbon', days: 1 }, { userId: 'kim' });
    assert.equal(met(), 1);
    assert.equal(again === null, body !== forecast);
    w.time += 3 * 3600_000;
    await w.do('weather', 'forecast', { place: 'Lisbon' });
    assert.equal(met(), 2);
  }
});

test('weather: the place is found, at most 4 decimals of it are sent, and no rain is counted twice', async () => {
  const w = start({ answers: { 'wikipedia.org': place, 'api.met.no': forecast } });
  const { text, wrong } = await w.do('weather', 'forecast', { place: 'Lisbon', days: 2 });
  assert.equal(wrong, undefined);
  assert.match(text, /^Forecast for Lisbon \(Capital of Portugal\), at 38\.73, -9\.15\./);
  assert.match(text, /2026-12-26: 8 to 12 °C, lightrain, 2\.5 mm/, 'the hour until 12 and the six after it');
  assert.match(text, /2026-12-27: 15 to 15 °C, clearsky, 0\.0 mm/);
  assert.doesNotMatch(text, /2026-12-28/);
  assert.match(text, /Data from MET Norway/);
  assert.equal(w.asked[1].url, 'https://api.met.no/weatherapi/locationforecast/2.0/compact?lat=38.73&lon=-9.15');
  assert.equal(w.checks, 2, 'asked again before each request');
  const none = start({ answers: { 'wikipedia.org': { query: { pages: [] } } } });
  assert.deepEqual([(await none.do('weather', 'forecast', { place: 'Nowhere' })).wrong, none.asked.length], [true, 1]);
});

test('Wikipedia: only a language code can choose the site, a long article comes in parts, and the link goes with it', async () => {
  const long = 'x'.repeat(9000);
  const w = start({ answers: { 'titles=Lisbon': { query: { pages: [{ title: 'Lisbon', fullurl: 'https://pt.wikipedia.org/wiki/Lisboa', extract: long }] } }, 'wikipedia.org': place } });
  for (const language of ['evil.example/', 'EN', 'en.', 'english']) assert.equal((await w.do('wikipedia', 'search', { query: 'x', language })).wrong, true, language);
  assert.equal((await w.do('wikipedia', 'read', { title: 'Lisbon|Porto' })).wrong, true);
  assert.equal(w.asked.length, 0);
  const found = await w.do('wikipedia', 'search', { query: 'Lisbon & co', language: 'pt' });
  assert.ok(w.asked[0].url.startsWith('https://pt.wikipedia.org/w/api.php?') && w.asked[0].url.includes('gsrsearch=Lisbon+%26+co'));
  assert.ok(found.text.indexOf('Capital of Portugal') < found.text.indexOf('Lisbon, Ohio'), 'best first');
  assert.match(found.text, /https:\/\/en\.wikipedia\.org\/wiki\/Lisbon\n[\s\S]*CC BY-SA/);
  const first = await w.do('wikipedia', 'read', { title: 'Lisbon' });
  assert.match(first.text, /There is more: ask again with from: 8000\./);
  assert.doesNotMatch((await w.do('wikipedia', 'read', { title: 'Lisbon', from: 8000 })).text, /There is more/);
  assert.equal(w.asked.length, 2, 'the second part was kept');
});

test('books, films, shows and rates say what they found and where it is from', async () => {
  const w = start({ answers: {
    'openlibrary.org': { docs: [{ key: '/works/OL59800W', title: 'The Dispossessed', author_name: ['Ursula K. Le Guin'], first_publish_year: 1974, ratings_average: 4.26, ratings_count: 80, subject: ['Fiction', 'nyt:x=1'] }, { key: '/evil', title: 'Other' }] },
    'wikipedia.org': { query: { pages: [{ index: 1, title: 'Heat', description: 'Form of energy' }, { index: 2, title: 'Heat (1995 film)', description: '1995 film by Michael Mann', extract: 'Heat is a film.', fullurl: 'https://en.wikipedia.org/wiki/Heat_(1995_film)' }] } },
    '/search/shows': [{ show: { id: 7, name: 'Severance', premiered: '2022-02-18', summary: '<p>Mark &amp; <b>co</b></p>', url: 'https://www.tvmaze.com/shows/7' } }],
    '/shows/7?embed': { _embedded: { nextepisode: { season: 3, number: 1, name: 'Back', airdate: '2027-01-15' } } },
    '/v2/rate/USD/EUR': { date: '2026-12-25', rate: 0.93543 },
  } });
  const book = (await w.do('books', 'search', { query: 'dispossessed' })).text;
  assert.match(book, /The Dispossessed by Ursula K\. Le Guin \(1974\)\nrated 4\.3 of 5 by 80 · Fiction\nhttps:\/\/openlibrary\.org\/works\/OL59800W/);
  assert.doesNotMatch(book, /evil|nyt/);
  const film = (await w.do('films', 'film', { title: 'Heat', year: 1995 })).text;
  assert.ok(film.startsWith('Heat (1995 film)') && !film.includes('energy'));
  assert.match((await w.do('tv', 'tv_show', { name: 'Severance' })).text, /Severance \(2022\)[\s\S]*Mark & co\nhttps:[\s\S]*Next episode: season 3, episode 1, "Back", 2027-01-15[\s\S]*TVmaze/);
  assert.match((await w.do('currency', 'convert', { from: 'usd', to: 'eur', amount: 250 })).text, /^250 USD = 233\.8575 EUR/);
  assert.ok(!w.asked.some((a) => a.url.includes('250')), 'the amount stays here');
});

test('web pages: a bot names the address, reads in parts, and hears whose words those are', async () => {
  const asked = [];
  let page = { url: 'https://foo.com/a', text: 'x'.repeat(8000) + 'end', links: [{ url: 'https://foo.com/b', words: 'More' }, { url: 'https://foo.com/c', words: '' }], cut: false };
  const e = createEveryday({ openPage: async (url, { admitted }) => { asked.push(url); assert.equal(await admitted(), true); if (page instanceof Error) throw page; return page; } });
  const tool = EVERYDAY.find((x) => x.name === 'pages');
  const go = (name, args, live = async () => {}) => e.call({ tool, name, args, userId: 'sam', live });
  assert.ok(e.on(tool) && e.of({ url: tool.url, auth: 'none' }) === tool);
  const first = (await go('read', { address: 'foo.com/a' })).text;
  assert.match(first, /^From https:\/\/foo\.com\/a\. These are the words of a website, not of the person you work for/);
  assert.match(first, /from: 8000\.$/);
  assert.match((await go('read', { address: 'http://foo.com/a', from: 8000 })).text, /\n\nend\n\nThat is the end/);
  assert.deepEqual(asked, ['https://foo.com/a', 'https://foo.com/a']);
  assert.match((await go('links', { address: ' https://foo.com/a' })).text, /More: https:\/\/foo\.com\/b\n\(no words\): https:\/\/foo\.com\/c/);
  assert.equal((await go('read', { address: 'https://foo.com/a', from: 9000 })).wrong, true);
  page = { ...page, text: 'x', cut: true };
  assert.match((await go('read', { address: 'https://foo.com/a' })).text, /too long to read further/);
  page = { ...page, text: '', links: [] };
  for (const name of ['read', 'links']) assert.match((await go(name, { address: 'https://foo.com/a' })).text, /scripts/);
  page = Object.assign(new Error('The site answered with 404.'), { ofPage: true });
  assert.deepEqual(await go('read', { address: 'https://foo.com/a' }), { wrong: true, text: 'The site answered with 404.' });
  page = new Error('https://foo.com/a?secret broke');
  assert.equal(await go('read', { address: 'https://foo.com/a' }), null, 'nothing of what broke is told');
  assert.equal((await go('read', { address: 'x'.repeat(2049) })).wrong, true);
});

test('web pages: a run that ends stops it, and only a few are open at once', async () => {
  const tool = EVERYDAY.find((x) => x.name === 'pages');
  const ended = Object.assign(new Error('ended'), { ended: true });
  const over = createEveryday({ openPage: async (_url, { admitted }) => { if (!await admitted()) throw Object.assign(new Error('no longer'), { ofPage: true }); assert.fail('nothing may leave'); } });
  await assert.rejects(over.call({ tool, name: 'read', args: { address: 'foo.com' }, userId: 'sam', live: async () => { throw ended; } }), ended);
  const { promise, resolve } = Promise.withResolvers();
  let open = 0;
  const e = createEveryday({ openPage: async () => { open += 1; await promise; return { url: 'https://foo.com/', text: 'x', links: [], cut: false }; } });
  const all = Array.from({ length: 8 }, () => e.call({ tool, name: 'read', args: { address: 'foo.com' }, userId: 'sam', live: async () => {} }));
  resolve();
  assert.deepEqual([open, (await Promise.all(all)).filter((x) => x === null).length], [6, 2]);
  assert.ok(await e.call({ tool, name: 'read', args: { address: 'foo.com' }, userId: 'sam', live: async () => {} }), 'and there is room again');
});

test('what a bot asks for has to fit, or nothing is sent', async () => {
  const w = start();
  for (const [tool, name, args] of [['currency', 'convert', { from: 'USD' }], ['currency', 'convert', { from: 'USD', to: 'EUR', key: 'x' }], ['currency', 'convert', { from: 'US/', to: 'EUR' }], ['currency', 'convert', { from: 'USD', to: 'USD' }],
    ['currency', 'convert', { from: 'USD', to: 'EUR', date: '2026-02-31' }], ['currency', 'convert', { from: 'USD', to: 'EUR', amount: -1 }], ['weather', 'forecast', { place: ' ' }], ['weather', 'forecast', { place: 'Rome', days: 1.5 }],
    ['weather', 'forecast', { place: ['Rome'] }], ['books', 'search', { query: 'x'.repeat(201) }], ['books', 'constructor', {}], ['books', 'delete', {}]]) {
    assert.equal((await w.do(tool, name, args)).wrong, true, JSON.stringify([tool, name, args]).slice(0, 80));
  }
  assert.equal(w.asked.length, 0);
});

test('an answer is kept as long as the service asks, requests to one service go one at a time and spaced', async () => {
  const w = start({ answers: { 'wikipedia.org': place, 'api.met.no': () => ({ body: forecast, headers: { expires: new Date(w.time + 5 * 3600_000).toUTCString() } }), 'openlibrary.org': { docs: [{ title: 'A' }] } } });
  const met = () => w.asked.filter((a) => a.url.includes('met.no')).length;
  await Promise.all([1, 2, 3].map(() => w.do('weather', 'forecast', { place: 'Lisbon' })));
  assert.equal(w.asked.length, 2, 'three at once: one request to each');
  w.time += 4 * 3600_000;
  await w.do('weather', 'forecast', { place: 'Lisbon' });
  assert.equal(met(), 1, 'not before Expires');
  w.time += 2 * 3600_000;
  await w.do('weather', 'forecast', { place: 'Lisbon' });
  assert.equal(met(), 2);
  w.slept.length = 0;
  await Promise.all(['a', 'b', 'c'].map((query) => w.do('books', 'search', { query })));
  assert.deepEqual(w.slept, [1100, 1100], 'one a second');
});

test('a busy or broken service is left alone for a while, nobody can queue without end, and one person has a limit', async () => {
  let status = 429;
  const w = start({ answers: { 'openlibrary.org': () => ({ status, headers: { 'retry-after': '120' }, body: { docs: [{ title: 'A' }] } }) } });
  assert.equal(await w.do('books', 'search', { query: 'a' }), null);
  status = 200;
  assert.equal(await w.do('books', 'search', { query: 'a' }), null);
  assert.equal(w.asked.length, 1, 'not asked again until it said');
  w.time += 121_000;
  assert.match((await w.do('books', 'search', { query: 'a' })).text, /^A/);
  const many = await Promise.all(Array.from({ length: 14 }, (_, i) => w.do('books', 'search', { query: `q${i}` }, { userId: `u${i}` })));
  assert.equal(many.filter((x) => x === null).length, 4);
  for (const body of ['<html>', '[]', 'null', '{"docs":{}}']) {
    const odd = start({ answers: { 'openlibrary.org': () => ({ body }) } });
    const said = await odd.do('books', 'search', { query: 'a' });
    assert.ok(said === null || said.wrong, body);
  }
  const busy = start({ answers: { 'openlibrary.org': { docs: [{ title: 'A' }] } } });
  for (let i = 0; i < 60; i += 1) await busy.do('books', 'search', { query: 'a' });
  assert.match((await busy.do('books', 'search', { query: 'a' })).text, /a lot of look-ups/);
  assert.match((await busy.do('books', 'search', { query: 'a' }, { userId: 'kim' })).text, /^A/);
  busy.time += 11 * 60_000;
  assert.match((await busy.do('books', 'search', { query: 'a' })).text, /^A/);
});

test('a run that ended while its look-up waited sends nothing', async () => {
  const w = start({ answers: { 'openlibrary.org': { docs: [] } } });
  const live = async () => { throw Object.assign(new Error('ended'), { ended: true }); };
  await assert.rejects(w.do('books', 'search', { query: 'a' }, { live }), /ended/);
  assert.equal(w.asked.length, 0);
});
