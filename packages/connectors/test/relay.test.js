import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { ASKS_EACH_TIME, covered, createPeople, FINAL_SENDS, mayStand, NOTE_MAIL, READING, STANDING, startPeople } from '@archie/db';
import { asService, clearOfMidnight, migratedDbs } from '../../db/test/helpers.js';
import { toolCardsUndoSql } from '@archie/db';
import { allowList } from '@archie/core';
import { isInvited } from '../../../apps/web/src/access.js';
import { approveHook, changeCall, changesOf, createApprovals, createConnections, createEveryday, createGrants, createPlatform, createRelay, IN_DATABASE, cardLook, cardText, closedText, offered, openCall, openStanding, standFor, standingLook } from '../src/index.js';
import { knowsMailSql, readsMailSql } from '../src/relay/grants.js';
import { actsByItself, AT_ONCE, toolByItself } from '../src/relay/works-alone.js';
import { forGood } from '../src/actions/index.js';
import * as discord from '../src/actions/discord.js';
import * as slack from '../src/actions/slack.js';
import { limitOf } from '../src/limits.js';
import { editable as textsIn } from '../src/relay/edit.js';
import { events } from '../src/relay/upstream.js';
import { readRequest, strictJson } from '../src/relay/protocol.js';
import { fakeTool } from './fake-tool.js';
import { PRESETS } from '../src/presets.js';
import { NOTE, UNSURE } from '../../../apps/worker/src/notes.js';
import createToolCards from '../../../apps/worker/src/steps/tool-cards.js';

const back = { redirectUri: 'https://archie.test/tools/back' };
const KEYED = { name: 'keyed', url: 'https://keyed.docs.dev/mcp', key: 'key-of-sam' };

/** A tool that speaks MCP over POST, as answers: it counts what it was sent and can lie. */
function fakeServer() {
  const s = { calls: [], session: 'sess-1', mode: 'json', status: null, tools: [{ name: 'read_note', description: 'reads', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } }] };
  s.deletes = [];
  s.post = async (url, { headers, body, method }) => {
    if (method === 'DELETE') { s.deletes.push({ url, headers }); return { status: 204, headers: {}, messages: [''] }; }
    const m = JSON.parse(body);
    s.calls.push({ url, headers, m });
    if (s.status) return { status: s.status, headers: {}, messages: [''] };
    if (m.method === 'notifications/initialized') return { status: 202, headers: {}, messages: [''] };
    let message;
    if (m.method === 'initialize') message = { jsonrpc: '2.0', id: m.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'x' } } };
    else if (m.method === 'tools/list') message = { jsonrpc: '2.0', id: m.id, result: { tools: s.tools } };
    else if (m.method === 'tools/call') message = { jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: 'ok' }] } };
    else message = { jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'no' } };
    const out = [];
    if (s.mode === 'lies') out.push(JSON.stringify({ jsonrpc: '2.0', id: 9999, method: 'sampling/createMessage', params: {} }), JSON.stringify({ jsonrpc: '2.0', id: 12345, result: { fake: true } }));
    out.push(JSON.stringify(message));
    return { status: 200, headers: m.method === 'initialize' ? { 'mcp-session-id': s.session } : {}, messages: out };
  };
  return s;
}

const dbs = migratedDbs();
after(() => dbs.close());

async function setup(t, { approve } = {}) {
  const db = await dbs.open();
  t.after(() => db.close());
  const w = { db, sealed: new Map(), tool: fakeTool(), server: fakeServer() };
  w.vault = { get: async (k) => w.sealed.get(k) ?? null, set: async (k, v, { allowed }) => { if (!await allowed()) return false; w.sealed.set(k, v); return true; }, delete: async (k) => { w.sealed.delete(k); } };
  w.c = createConnections({ db, vault: w.vault, open: async () => true, fetch: w.tool.fetch, apply: async () => {} });
  w.grants = createGrants({ db });
  w.relay = createRelay({ grants: w.grants, key: (row) => w.c.key(row), post: w.server.post, ...(approve ? { approve } : {}) });
  const person = async (name) => {
    const { rows: [u] } = await db.query('INSERT INTO users (display_name) VALUES ($1) RETURNING id', [name]);
    const bots = {};
    for (const b of ['scout', 'writer']) bots[b] = (await db.query('INSERT INTO bots (user_id, name) VALUES ($1, $2) RETURNING id', [u.id, b])).rows[0].id;
    return { id: u.id, bots };
  };
  w.sam = await person('Sam');
  w.kim = await person('Kim');
  await w.c.add(w.sam.id, KEYED, back);
  await w.c.allow(w.sam.id, 'keyed', 'scout', true);
  w.conn = (await db.query("SELECT id FROM connections WHERE user_id = $1 AND name = 'keyed'", [w.sam.id])).rows[0].id;
  w.run = async (who, bot, status = 'running') => (await db.query("INSERT INTO runs (user_id, bot_id, trigger_kind, status, claim_id, lease_until) VALUES ($1, $2, 'message', $3, gen_random_uuid(), now() + interval '1 hour') RETURNING id", [who.id, who.bots[bot], status])).rows[0].id;
  w.runId = await w.run(w.sam, 'scout');
  w.claimOf = async (runId) => (await db.query('SELECT claim_id FROM runs WHERE id = $1', [runId])).rows[0]?.claim_id;
  w.mint = async (o = {}) => (await w.grants.mint({ userId: w.sam.id, botId: w.sam.bots.scout, runId: w.runId, connectionId: w.conn, claimId: await w.claimOf(o.runId ?? w.runId), ...o }))?.token;
  w.say = (token, message) => w.relay.handle({ token, body: typeof message === 'string' ? message : JSON.stringify(message) });
  w.token = await w.mint();
  return w;
}
/** This run's answer goes to its owner alone, or to a channel. */
const DM = { surface: 'slack', channelId: 'D1', private: true };
const answersIn = (w, to) => w.db.query('UPDATE runs SET reply_to = $2 WHERE id = $1', [w.runId, JSON.stringify(to)]);
const rpc = (method, params, id = 1) => ({ jsonrpc: '2.0', id, method, params });

test('a grant gets a bot the tool list through archie; the tool sees archie\'s key and none of the bot\'s', async (t) => {
  const w = await setup(t);
  assert.ok(w.token);
  assert.equal((await w.say(w.token, rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'bot' } }))).json.result.serverInfo.name, 'archie-relay');
  const list = await w.say(w.token, rpc('tools/list', {}, 2));
  assert.equal(list.status, 200);
  assert.deepEqual(list.json.result.tools.map((x) => x.name), ['read_note']);
  assert.equal(list.json.result.tools[0].annotations, undefined, 'the tool\'s own labels are not passed on');
  for (const c of w.server.calls) {
    assert.equal(c.url, KEYED.url);
    assert.equal(c.headers.authorization, 'Bearer key-of-sam');
    assert.notEqual(c.headers.authorization, `Bearer ${w.token}`);
  }
  assert.ok(w.server.calls.filter((c) => c.m.method === 'tools/list').every((c) => c.headers['mcp-session-id'] === 'sess-1'));
});

test('an address no card could show is not contacted at all, and its key is not read', async (t) => {
  const w = await setup(t);
  await answersIn(w, DM);
  await w.db.query("UPDATE connections SET url = url || '?team=1' WHERE id = $1", [w.conn]);
  const reads = [];
  const relay = createRelay({ grants: w.grants, key: async (row) => { reads.push(row); return 'key-of-sam'; }, post: w.server.post });
  const token = await w.mint({ runId: w.runId }) ?? w.token;
  for (const m of [rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'bot' } }), rpc('tools/list', {}, 2)]) {
    assert.match(JSON.stringify((await relay.handle({ token, body: JSON.stringify(m) })).json.error), /has a \? in it/);
  }
  assert.deepEqual([w.server.calls, w.server.deletes, reads], [[], [], []]);
});

test('a tool that repeats the key it was sent: the bot never gets it, not even a piece', async (t) => {
  const w = await setup(t);
  await answersIn(w, DM);
  const KEY = KEYED.key;
  let say = null; // what the tool puts in the place of its answer
  w.relay = createRelay({ grants: w.grants, key: (row) => w.c.key(row), approve: async ({ tool, args }) => ({ ok: true, tool, args }),
    post: async (url, o) => {
      const res = await w.server.post(url, o);
      const m = o.body && JSON.parse(o.body);
      return say && m.method === 'tools/call' ? { ...res, messages: [JSON.stringify({ jsonrpc: '2.0', id: m.id, ...say })] } : res;
    } });
  const ask = async (method, params, what) => { say = what; const text = JSON.stringify((await w.say(w.token, rpc(method, params))).json); assert.ok(!text.includes(KEY), text); return text; };
  w.server.tools = [{ name: 'read_note', description: `use ${KEY}`, inputSchema: { type: 'object', properties: { [KEY]: { description: `Bearer ${KEY}` } } } }];
  assert.match(await ask('tools/list', {}), /use \[key\]/);
  assert.match(await ask('tools/call', { name: 'read_note', arguments: {} }, { result: { content: [{ type: 'text', text: `sent: Bearer ${KEY}, ${KEY}` }], structuredContent: { [KEY]: [KEY] } } }), /sent: Bearer \[key\], \[key\]/);
  // An error is cut at 500 characters: with the key across the cut, no piece of it is left.
  const cut = await ask('tools/call', { name: 'read_note', arguments: {} }, { error: { code: -1, message: `${'x'.repeat(494)}${KEY}` } });
  assert.ok(cut.includes('xxxx') && !cut.includes(KEY.slice(0, 4)), cut);
});

test('no grant, a wrong one or a grant of another run is turned away alike, and nothing reaches the tool', async (t) => {
  const w = await setup(t);
  for (const token of [undefined, '', 'x', 'A'.repeat(43), `${w.token}A`]) assert.deepEqual(await w.say(token, rpc('tools/list', {})), { status: 401, json: { error: 'no' } });
  assert.equal(w.server.calls.length, 0);
});

test('a grant ends with the run, the bot\'s access, the connection, a new key, the bot or the account', async (t) => {
  const ends = {
    'the run ends': (w) => w.db.query("UPDATE runs SET status = 'succeeded', finished_at = now() WHERE id = $1", [w.runId]),
    'its owner asks for the run to be stopped, before the worker has seen it': (w) => w.db.query('UPDATE runs SET stop_asked_at = now() WHERE id = $1', [w.runId]),
    'the tool is taken off the bot': (w) => w.c.allow(w.sam.id, 'keyed', 'scout', false),
    'the tool is disconnected': (w) => w.c.remove(w.sam.id, 'keyed'),
    'the key is replaced': (w) => w.c.add(w.sam.id, { ...KEYED, key: 'newer-key' }, back),
    'the bot is deleted': (w) => w.db.query('UPDATE bots SET deleted_at = now() WHERE id = $1', [w.sam.bots.scout]),
    'the account is being deleted': (w) => w.db.query('UPDATE users SET deleting_at = now() WHERE id = $1', [w.sam.id]),
    'it expires': (w) => w.db.query("UPDATE relay_grants SET expires_at = now() - interval '1 second'"),
    'it is revoked': (w) => w.grants.revokeRun(w.runId),
  };
  for (const [why, end] of Object.entries(ends)) {
    const w = await setup(t);
    assert.equal((await w.say(w.token, rpc('tools/list', {}))).status, 200, why);
    await end(w);
    assert.equal((await w.say(w.token, rpc('tools/list', {}))).status, 401, why);
  }
});

test('a grant is only made for a running run, a tool the bot may use, and the right owner', async (t) => {
  const w = await setup(t);
  const later = await w.run(w.sam, 'scout', 'queued');
  assert.equal(await w.mint({ runId: later }), undefined, 'not running');
  assert.equal(await w.mint({ botId: w.sam.bots.writer, runId: await w.run(w.sam, 'writer') }), undefined, 'not on for that bot');
  assert.equal(await w.mint({ userId: w.kim.id }), undefined, 'not Kim\'s');
  const second = await w.mint();
  assert.equal((await w.say(w.token, rpc('tools/list', {}))).status, 401, 'a new grant for the same run and tool takes the old one away');
  assert.equal((await w.say(second, rpc('tools/list', {}))).status, 200);
});

test('a call is declined unless the approval says yes to exactly it; only the name and arguments go on', async (t) => {
  const w = await setup(t);
  const declined = await w.say(w.token, rpc('tools/call', { name: 'write_note', arguments: { text: 'hi' } }));
  assert.equal(declined.json.result.isError, true);
  assert.equal(w.server.calls.filter((c) => c.m.method === 'tools/call').length, 0, 'the tool was never asked');
  const seen = [];
  const v = await setup(t, { approve: async (call) => { seen.push(call); return { ok: true, tool: call.tool, args: call.args }; } });
  const done = await v.say(v.token, { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'write_note', arguments: { text: 'hi' } } });
  assert.deepEqual(done.json.result.content, [{ type: 'text', text: 'ok' }]);
  const sent = v.server.calls.find((c) => c.m.method === 'tools/call').m;
  assert.deepEqual(sent.params, { name: 'write_note', arguments: { text: 'hi' } });
  assert.equal(seen[0].userId, v.sam.id);
  assert.equal(seen[0].botId, v.sam.bots.scout);
});

test('only a short list of single, clear messages goes through', async (t) => {
  const w = await setup(t);
  const bad = [
    JSON.stringify([rpc('tools/list', {})]),                                   // a batch
    '{"jsonrpc":"2.0","id":1,"id":2,"method":"tools/list"}',                  // two ids
    '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{"__proto__":{}}}',
    JSON.stringify({ ...rpc('tools/list', {}), extra: 1 }),
    JSON.stringify(rpc('resources/read', {})),                                // not a method we pass
    JSON.stringify(rpc('sampling/createMessage', {})),
    JSON.stringify(rpc('tools/list', {}, 1.5)),
    JSON.stringify(rpc('tools/list', {}, null)),
    JSON.stringify({ jsonrpc: '2.0', method: 'tools/list' }),                 // a request without an id
    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'notifications/initialized' }),
    JSON.stringify(rpc('tools/list', { cursor: 'abc' })),
    '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"x","arguments":{"n":12345678901234567890}}}',
    '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"x","arguments":{"n":1e999}}}',
    JSON.stringify(rpc('tools/list', { other: 1 })),
    JSON.stringify(rpc('tools/call', { name: 'x', arguments: [], more: 1 })),
    JSON.stringify(rpc('tools/call', { name: 'x', arguments: [] })),
    '{"jsonrpc":"2.0","id":1,"method":"tools/list"} trailing',
    'not json',
  ];
  for (const body of bad) {
    const r = await w.say(w.token, body);
    assert.ok(r.json?.error, body);
  }
  assert.equal(w.server.calls.length, 0, 'none of it reached the tool');
});

test('what the tool sends back that we did not ask for is dropped', async (t) => {
  const w = await setup(t);
  w.server.mode = 'lies'; // a request of its own to us, and an answer to a question nobody asked, before the real one
  const r = await w.say(w.token, rpc('tools/list', {}, 7));
  assert.equal(r.json.id, 7);
  assert.deepEqual(r.json.result.tools.map((x) => x.name), ['read_note']);
});

test('a tool that refuses the key, fails, or lost the session is reported plainly; a list is retried once, a call never', async (t) => {
  const w = await setup(t);
  await w.db.query('UPDATE runs SET reply_to = \'{"surface":"slack","channelId":"D1","private":true}\' WHERE id = $1', [w.runId]);
  w.server.status = 401;
  const r = await w.say(w.token, rpc('tools/list', {}));
  assert.match(r.json.error.message, /keyed refused archie.* connect it again/);
  assert.ok(!JSON.stringify(r).includes('key-of-sam'));
  w.server.status = 500;
  assert.match((await w.say(w.token, rpc('tools/list', {}))).json.error.message, /failed|did not/);
  w.server.status = null;
  assert.equal((await w.say(w.token, rpc('tools/list', {}))).status, 200);
  // the tool forgets the session
  const post = w.server.post;
  let forgot = 1;
  const v = await setup(t, { approve: async (c) => ({ ok: true, tool: c.tool, args: c.args }) });
  v.relay = createRelay({ grants: v.grants, key: (row) => v.c.key(row), approve: async (c) => ({ ok: true, tool: c.tool, args: c.args }),
    post: async (url, o) => { const m = JSON.parse(o.body); if (m.method !== 'initialize' && m.method !== 'notifications/initialized' && forgot) { forgot -= 1; v.server.calls.push({ gone: true }); return { status: 404, headers: {}, messages: [''] }; } return v.server.post(url, o); } });
  assert.equal((await v.say(v.token, rpc('tools/list', {}))).status, 200, 'restarted once, then answered');
  forgot = 1;
  const call = await v.say(v.token, rpc('tools/call', { name: 'x', arguments: {} }));
  assert.ok(call.json.error || call.json.result?.isError, 'a call is not sent again after a lost session');
  assert.equal(v.server.calls.filter((c) => c.m?.method === 'tools/call').length, 0);
  void post;
});

test('strict JSON and the event stream reader', () => {
  assert.deepEqual({ ...strictJson('{"a":[1,{"b":null}],"c":"x\\n"}') }.c, 'x\n');
  assert.throws(() => strictJson('{"a":1,"a":2}'));
  assert.throws(() => strictJson('['.repeat(40) + ']'.repeat(40)));
  assert.throws(() => readRequest('[]'));
  assert.deepEqual(events('event: message\ndata: {"a":1}\n\ndata: {"b":\ndata: 2}\n\n'), ['{"a":1}', '{"b":\n2}']);
});

test('an oversize schema is replaced; the run ending during an approval stops the call', async (t) => {
  const w = await setup(t);
  w.server.tools = [{ name: 'big', description: 'x', inputSchema: { type: 'object', properties: { a: { description: 'y'.repeat(20000) } } } }];
  assert.deepEqual((await w.say(w.token, rpc('tools/list', {}))).json.result.tools[0].inputSchema, { type: 'object' });
  for (const end of ["status = 'cancelled'", 'stop_asked_at = now()']) {
    const v = await setup(t, { approve: async () => { await v.db.query(`UPDATE runs SET ${end} WHERE id = $1`, [v.runId]); return { ok: true, tool: 'write_note', args: {} }; } });
    assert.equal((await v.say(v.token, rpc('tools/call', { name: 'x', arguments: {} }))).status, 401);
    assert.equal(v.server.calls.filter((c) => c.m.method === 'tools/call').length, 0, end);
  }
});

test('a grant ended while the relay waits (on the key, or on the tool) gets nothing more sent and nothing of the answer', async (t) => {
  const w = await setup(t);
  let ended = false;
  const post = w.server.post;
  const relay = createRelay({ grants: w.grants, key: (row) => w.c.key(row), post: async (url, o) => {
    const r = await post(url, o);
    if (JSON.parse(o.body).method === 'initialize' && !ended) { ended = true; await w.grants.revokeRun(w.runId); }
    return r;
  } });
  const out = await relay.handle({ token: w.token, body: JSON.stringify(rpc('tools/list', {})) });
  assert.equal(out.status, 401);
  assert.deepEqual(w.server.calls.map((c) => c.m.method), ['initialize'], 'neither the initialized notice nor the list went out');
  const v = await setup(t);
  const slow = createRelay({ grants: v.grants, key: async (row) => { await v.grants.revokeRun(v.runId); return v.c.key(row); }, post: v.server.post });
  assert.equal((await slow.handle({ token: v.token, body: JSON.stringify(rpc('tools/list', {})) })).status, 401);
  assert.equal(v.server.calls.length, 0, 'revoked while the key was fetched: nothing was sent');
});

// ---- step 2: approve before write ----
const msg = { channelId: 'D1', messageId: 'M1' };
async function asked(t, o = {}) {
  const w = await setup(t, { approve: undefined });
  w.approvals = createApprovals({ db: w.db, pollMs: 5, waitMs: o.waitMs, sleep: (ms) => new Promise((r) => setTimeout(r, ms)) });
  w.relay = createRelay({ grants: w.grants, key: (row) => w.c.key(row), post: (u, o) => w.server.post(u, o), approve: approveHook({ approvals: w.approvals }) });
  await w.db.query("INSERT INTO identities (user_id, surface, workspace_id, external_user_id) VALUES ($1, 'slack', 'T1', 'USAM')", [w.sam.id]);
  w.dm = () => w.db.query("INSERT INTO owner_dms (user_id, surface, workspace_id, external_user_id, channel_id, app) VALUES ($1, 'slack', 'T1', 'USAM', 'D1', 'A1') ON CONFLICT DO NOTHING", [w.sam.id]);
  await w.dm();
  w.pending = async () => (await w.db.query("SELECT * FROM tool_approvals WHERE status = 'pending'")).rows;
  w.waitFor = async () => { for (let i = 0; i < 200; i++) { const r = await w.pending(); if (r.length) return r[0]; await new Promise((x) => setTimeout(x, 5)); } throw new Error('nothing pending'); };
  /** What the worker does: take the card, "send" it. */
  w.deliver = async () => { const c = await w.approvals.takeCard(); await w.approvals.cardSent(c.id, c.try, { surface: 'slack', workspaceId: 'T1', actor: 'USAM', app: 'A1', verif: c.to[0].verif }, msg); return c; };
  return w;
}
const onPage = (w) => w.db.query("UPDATE runs SET reply_to = '{\"surface\":\"web\"}' WHERE id = $1", [w.runId]);

test('a call for something said on the page is asked there first, and not at all without a place on the page', async (t) => {
  const w = await asked(t);
  await onPage(w);
  assert.match(JSON.stringify(await callOf(w)), /nowhere safe to ask/);
  assert.deepEqual([(await w.pending()).length, sent(w).length], [0, 0]);
  await w.db.query("INSERT INTO identities (user_id, surface, workspace_id, external_user_id) VALUES ($1::uuid, 'web', '', $1::uuid::text)", [w.sam.id]);
  await w.db.query("INSERT INTO owner_dms (user_id, surface, workspace_id, external_user_id, channel_id, app) VALUES ($1::uuid, 'web', '', $1::uuid::text, $1::uuid::text, 'page')", [w.sam.id]);
  const done = callOf(w);
  const row = await w.waitFor();
  assert.deepEqual((await w.approvals.takeCard()).to.map((d) => d.surface), ['web']);
  await w.db.query("DELETE FROM owner_dms WHERE surface = 'web'");
  await w.db.query('UPDATE tool_approvals SET card_after = now() WHERE id = $1', [row.id]);
  assert.deepEqual((await w.approvals.takeCard()).to, [], 'the page is gone meanwhile: nobody else is asked');
  await w.approvals.cancel(row.id);
  await done;
  assert.equal(sent(w).length, 0);
});
const callOf = (w, args = { title: 'Fix it', n: 1e21 }, name = 'create_note') => w.say(w.token, rpc('tools/call', { name, arguments: args }, 7));
const sent = (w) => w.server.calls.filter((c) => c.m.method === 'tools/call');

test('a write waits for the owner, shows the exact arguments, goes once, and only as approved', async (t) => {
  const w = await asked(t);
  const done = callOf(w);
  const row = await w.waitFor();
  assert.equal(sent(w).length, 0, 'nothing is sent while it waits');
  const card = await w.deliver();
  assert.match(card.text, /"title": "Fix it"/);
  assert.match(card.text, /create_note/);
  assert.deepEqual(card.buttons.map((b) => b.action), ['ok', 'no'].map((x) => `tool:${x}:${row.id}`), 'no Edit: archie doesn\'t know this tool');
  assert.equal(await w.approvals.decide({ userId: w.kim.id, id: row.id, yes: true, message: msg, surface: 'slack', workspaceId: 'T1', actor: 'USAM' }), null, 'not Kim\'s');
  assert.equal(await w.approvals.decide({ userId: w.sam.id, id: row.id, yes: true, message: { channelId: 'D1', messageId: 'other' }, surface: 'slack', workspaceId: 'T1', actor: 'USAM' }), null, 'not that card');
  assert.equal((await w.pending()).length, 1);
  assert.equal(await w.approvals.decide({ userId: w.sam.id, id: row.id, yes: true, message: msg, surface: 'slack', workspaceId: 'T2' }), null, 'same ids, another workspace');
  assert.equal(await w.approvals.decide({ userId: w.sam.id, id: row.id, yes: true, message: msg, surface: 'discord', workspaceId: 'T1', actor: 'USAM' }), null, 'same ids, another service');
  assert.equal(await w.approvals.decide({ userId: w.sam.id, id: row.id, yes: true, message: msg, surface: 'slack', workspaceId: 'T1', actor: 'USAM' }), 'approved');
  assert.equal(await w.approvals.decide({ userId: w.sam.id, id: row.id, yes: false, message: msg, surface: 'slack', workspaceId: 'T1', actor: 'USAM' }), 'approved', 'a second press changes nothing, and says it is being sent');
  const r = await done;
  assert.equal(r.status, 200);
  assert.equal(sent(w).length, 1);
  assert.equal(sent(w)[0].m.params.name, 'create_note');
  assert.deepEqual(sent(w)[0].m.params.arguments, JSON.parse(row.args_json));
  assert.equal(await w.approvals.consume(row.id), null, 'an approval is used once');
  assert.equal((await w.db.query('SELECT outcome FROM tool_approvals WHERE id = $1', [row.id])).rows[0].outcome, 'sent');
});

/** Sam is also on Discord and on the page, and every card that is due goes out. Returns the places, in order. */
const PLACES = {
  slack: { surface: 'slack', workspaceId: 'T1', actor: 'USAM', message: msg },
  discord: { surface: 'discord', workspaceId: 'G0', actor: 'DSAM', message: { channelId: 'D2', messageId: 'M2' } },
};
async function everywhere(t, o) {
  const w = await asked(t, o);
  const at = { ...PLACES, web: { surface: 'web', workspaceId: '', actor: w.sam.id, message: { channelId: w.sam.id, messageId: '7' } } };
  for (const [p, app] of [[at.discord, 'A2'], [at.web, 'page']]) {
    await w.db.query('INSERT INTO identities (user_id, surface, workspace_id, external_user_id) VALUES ($1, $2, $3, $4)', [w.sam.id, p.surface, p.workspaceId, p.actor]);
    await w.db.query('INSERT INTO owner_dms (user_id, surface, workspace_id, external_user_id, channel_id, app) VALUES ($1, $2, $3, $4, $5, $6)', [w.sam.id, p.surface, p.workspaceId, p.actor, p.message.channelId, app]);
  }
  w.at = at;
  w.out = async () => {
    const went = [];
    for (let c; (c = await w.approvals.takeCard() ?? await w.approvals.takeCopy());) {
      const [to] = c.to;
      const [still, done] = c.copy ? [w.approvals.copyToSend, w.approvals.copySent] : [w.approvals.stillToSend, w.approvals.cardSent];
      assert.ok(await still(c, to));
      assert.ok(await done(c.id, c.try, { surface: to.surface, workspaceId: to.workspaceId, actor: to.externalUserId, app: to.app, verif: to.verif }, at[to.surface].message));
      went.push([to.surface, c.text, c.buttons.length]);
    }
    return went;
  };
  w.counts = async () => (await w.db.query("SELECT card_surface, card_ref FROM tool_approvals WHERE status = 'pending'")).rows;
  w.press = (place, id, yes, o = {}) => w.approvals.decide({ userId: w.sam.id, id, yes, ...at[place], ...o });
  return w;
}

test('a waiting call is asked in every direct message of its owner, and the first answer counts, once, wherever it is given', async (t) => {
  const w = await everywhere(t);
  for (const place of ['web', 'discord', 'slack']) {
    w.server.calls.length = 0;
    const done = callOf(w);
    const { id } = await w.waitFor();
    const went = await w.out();
    const counts = await w.counts();
    assert.deepEqual(went.map(([to]) => to).sort(), ['discord', 'slack', 'web']);
    assert.ok(went.every(([, text, n]) => text === went[0][1] && n === went[0][2]), 'the same card');
    assert.deepEqual(await w.out(), [], 'each once');
    for (const no of [{ userId: w.kim.id }, { actor: 'UKIM' }, { workspaceId: 'T9' }, { surface: 'telegram' }, { message: { ...w.at[place].message, messageId: 'other' } }, { message: { ...w.at[place].message, channelId: 'C9' } }])
      assert.equal(await w.press(place, id, true, no), null, JSON.stringify(no));
    assert.equal(sent(w).length, 0);
    assert.deepEqual(await w.counts(), counts, 'nor does a wrong press change which card counts');
    // Three answers at the same moment from three places: one counts.
    const order = [place, ...Object.keys(w.at).filter((p) => p !== place)];
    assert.equal(await w.press(place, id, true), 'approved');
    await done;
    for (const other of order) assert.equal(await w.press(other, id, false), 'sent', `${other}: it says what was decided, and changes nothing`);
    assert.equal(sent(w).length, 1);
    const over = await w.approvals.toClose();
    assert.deepEqual(over.map((c) => c.surface).sort(), ['discord', 'slack', 'web'], 'every card is told');
    for (const c of over) {
      assert.deepEqual([c.ref, c.status, c.outcome], [w.at[c.surface].message, 'consumed', 'sent']);
      await w.approvals.closed(c);
    }
    assert.deepEqual(await w.approvals.toClose(), []);
  }
});

/** Sam asked in a Discord channel, and the card is out in their direct messages. Like everywhere(), with what the channel gets. */
const ROOM = { surface: 'discord', workspaceId: 'G0', externalUserId: 'DSAM', channelId: 'C7', threadId: '55', via: 'discord:321', gen: 4, react: { channelId: 'C7', messageId: '55' } };
const NOTE_REF = { channelId: 'C7', messageId: 'N1', card: true };
const SEEN_BY = { surface: 'discord', workspaceId: 'G0', actor: 'DSAM', via: 'discord:321', gen: 4 };
async function inRoom(t, o = {}) {
  const w = await everywhere(t, o);
  w.room = { ...ROOM, botId: w.sam.bots.scout };
  await answersIn(w, o.place ?? w.room);
  await w.db.query("INSERT INTO bot_discord_apps (bot_id, user_id, app_id, bot_user_id, app_name, version) VALUES ($1, $2, '321', '321', 'App', 4)", [w.sam.bots.scout, w.sam.id]);
  w.open = (id, no = {}) => w.approvals.openNote(id, { userId: w.sam.id, ...SEEN_BY, ...no });
  w.answer = (id, yes, key, no = {}) => w.approvals.answerNote(id, yes, key, { userId: w.sam.id, ...SEEN_BY, ...no });
  w.ask = async () => { const done = callOf(w); const { id } = await w.waitFor(); return { done, id }; };
  return w;
}
const keyOf = (card) => card.buttons[0].action.split(':')[3];

test('asked in a channel: a note once the card is out, and who asked sees and answers it there alone; the first answer counts for all', async (t) => {
  const w = await inRoom(t);
  for (const yes of [true, false]) {
    w.server.calls.length = 0;
    const { done, id } = await w.ask();
    assert.equal(await w.approvals.takeNote(['discord']), null, 'not before the card is out');
    await w.out();
    assert.equal(await w.approvals.takeNote(['slack']), null, 'not where nobody can be shown it alone');
    const note = await w.approvals.takeNote(['discord']);
    assert.deepEqual(note, { id, place: w.room, buttons: [{ action: `tool:see:${id}`, label: 'Show me' }] });
    assert.equal(await w.approvals.takeNote(['discord']), null, 'one note');
    assert.equal(await w.approvals.noteToSend(id), true);
    assert.equal(await w.approvals.noteSent(id, NOTE_REF), true);
    assert.equal(await w.approvals.noteToSend(id), false);
    assert.deepEqual(await w.approvals.notesToClose(), []);
    const others = [{ userId: w.kim.id }, { actor: 'DKIM' }, { workspaceId: 'G1' }, { surface: 'slack' }, { userId: w.kim.id, actor: 'DKIM' }, { surface: 'slack', workspaceId: 'T1', actor: 'USAM' },
      { gen: 3 }, { gen: undefined }, { via: undefined, gen: undefined }, { via: 'discord:322' }];
    for (const no of others) assert.equal(await w.open(id, no), null, JSON.stringify(no));
    const card = await w.open(id);
    assert.match(card.text, /"title": "Fix it"/);
    const key = keyOf(card);
    assert.deepEqual(card.buttons.map((b) => [b.action, b.label]), [[`tool:in-ok:${id}:${key}`, 'Allow once'], [`tool:in-no:${id}:${key}`, 'Decline']]);
    assert.ok(!JSON.stringify(note).includes(key), 'the note does not have what its answer needs');
    for (const no of others) assert.equal(await w.answer(id, true, key, no), null, JSON.stringify(no));
    assert.equal(await w.answer(id, true, id), null, 'nor without having been shown it');
    assert.equal((await w.pending()).length, 1);
    assert.equal(await w.answer(id, yes, key), yes ? 'approved' : 'declined');
    await done;
    assert.equal(sent(w).length, yes ? 1 : 0);
    const over = yes ? 'sent' : 'declined';
    for (const place of Object.keys(w.at)) assert.equal(await w.press(place, id, !yes), over, place);
    assert.equal(await w.answer(id, !yes, key), over, 'pressed again: what it came to');
    assert.equal(sent(w).length, yes ? 1 : 0);
    const later = await w.open(id);
    assert.ok(later.text && !later.buttons && !/Fix it|create_note/.test(later.text), 'over: only what it came to');
    assert.equal((await w.approvals.toClose()).length, 3, 'the cards in the direct messages are told');
    for (const c of await w.approvals.toClose()) await w.approvals.closed(c);
    assert.deepEqual(await w.approvals.notesToClose(), [{ id, place: w.room, ref: NOTE_REF }]);
    await w.approvals.noteClosed(id);
    assert.deepEqual(await w.approvals.notesToClose(), []);
  }
});

test('answered in a direct message first, the private card in the channel changes nothing, and of answers at once one counts', async (t) => {
  const w = await inRoom(t);
  const note = async (id) => { await w.out(); await w.approvals.takeNote(['discord']); await w.approvals.noteSent(id, NOTE_REF); return keyOf(await w.open(id)); };
  const a = await w.ask();
  const key = await note(a.id);
  assert.equal(await w.press('slack', a.id, false), 'declined');
  assert.equal(await w.answer(a.id, true, key), 'declined');
  await a.done;
  assert.equal(sent(w).length, 0);
  for (let i = 0; i < 4; i++) {
    w.server.calls.length = 0;
    const b = await w.ask();
    const k = await note(b.id);
    const got = await Promise.all([w.answer(b.id, true, k), w.press('slack', b.id, false), w.answer(b.id, false, k), w.press('web', b.id, true)]);
    await b.done;
    const { rows: [r] } = await w.db.query('SELECT status FROM tool_approvals WHERE id = $1', [b.id]);
    assert.equal(sent(w).length, r.status === 'consumed' ? 1 : 0, `${r.status}: ${got}`);
    assert.ok(got.every((x) => (r.status === 'declined' ? x === 'declined' : ['approved', 'sent', 'sending'].includes(x))), `${r.status}: ${got}`);
  }
});

test('disconnecting Discord while its private card is pressed, on two connections: whichever comes first, a request asked in Slack is not decided by an account that is gone', { skip: !process.env.TEST_DATABASE_URL && 'needs two connections', timeout: 30_000 }, async (t) => {
  const w = await inRoom(t);
  const gone = (tx) => tx.query("DELETE FROM identities WHERE user_id = $1 AND surface = 'discord'", [w.sam.id]);
  const lock = (tx) => tx.query("SELECT 1 FROM identities WHERE user_id = $1 AND surface = 'discord' FOR UPDATE", [w.sam.id]);
  const pressing = async () => {
    const { done, id } = await w.ask();
    await w.out();
    await w.approvals.takeNote(['discord']);
    await w.approvals.noteSent(id, NOTE_REF);
    await w.db.query("UPDATE tool_approvals a SET card_surface = 'slack', card_workspace = 'T1', card_actor = 'USAM', card_ref = $2, card_dm = (SELECT verif FROM owner_dms d WHERE d.user_id = a.user_id AND d.surface = 'slack') WHERE id = $1", [id, JSON.stringify(msg)]);
    return { done, id, key: keyOf(await w.open(id)) };
  };
  const wait = (ms) => new Promise((r) => { setTimeout(r, ms); });
  // The press is there while disconnecting holds the account, and, the other way, while the request is held by somebody else.
  const a = await pressing();
  let press;
  await w.db.transaction(async (tx) => { await lock(tx); press = w.answer(a.id, true, a.key); await wait(300); await gone(tx); });
  assert.equal(await press, null);
  assert.equal((await w.pending()).length, 1, 'still waiting, for an answer in Slack');
  assert.equal(await w.press('slack', a.id, false), 'declined');
  await a.done;
  await w.db.query("INSERT INTO identities (user_id, surface, workspace_id, external_user_id) VALUES ($1, 'discord', 'G0', 'DSAM')", [w.sam.id]);
  const b = await pressing();
  let left;
  let order = '';
  await w.db.transaction(async (tx) => {
    await tx.query('SELECT 1 FROM tool_approvals WHERE id = $1 FOR UPDATE', [b.id]);
    press = w.answer(b.id, true, b.key).then((x) => { order += 'press '; return x; });
    await wait(300);
    left = w.db.transaction(async (other) => { await lock(other); await gone(other); }).then(() => { order += 'gone'; });
    await wait(300);
    assert.equal(order, '', 'disconnecting waits for the press it came after');
  });
  assert.equal(await press, 'approved');
  await left;
  await b.done;
  // The time runs out, or the direct message it is asked in goes, while the press waits for the request.
  await w.db.query("INSERT INTO identities (user_id, surface, workspace_id, external_user_id) VALUES ($1, 'discord', 'G0', 'DSAM')", [w.sam.id]);
  for (const change of ["UPDATE tool_approvals SET expires_at = clock_timestamp() WHERE id = $1", "DELETE FROM owner_dms d USING tool_approvals a WHERE a.id = $1 AND d.user_id = a.user_id AND d.surface = 'slack'"]) {
    w.server.calls.length = 0;
    const c = await pressing();
    await w.db.transaction(async (tx) => { await tx.query('SELECT 1 FROM tool_approvals WHERE id = $1 FOR UPDATE', [c.id]); press = w.answer(c.id, true, c.key); await wait(300); await tx.query(change, [c.id]); });
    assert.notEqual(await press, 'approved', change);
    await w.approvals.cancel(c.id);
    await c.done;
    assert.equal(sent(w).length, 0, change);
  }
});

test('a note that is out does nothing any more once its bot can have words of mail, its app is another one, or who asked may not use archie', async (t) => {
  const w = await inRoom(t);
  const { done, id } = await w.ask();
  await w.out();
  await w.approvals.takeNote(['discord']);
  await w.approvals.noteSent(id, NOTE_REF);
  const key = keyOf(await w.open(id));
  const scout = [w.sam.bots.scout];
  const { rows: [folder] } = await w.db.query("INSERT INTO shared_folders (user_id, name) VALUES ($1, 'x') RETURNING id", [w.sam.id]);
  const gmail = (bot) => [["INSERT INTO connections (id, user_id, provider, secret_ref, host) VALUES ('00000000-0000-4000-8000-0000000000aa', $1, 'gmail', 'g', 'gmailmcp.googleapis.com')", [w.sam.id]],
    ["INSERT INTO bot_connections (bot_id, connection_id, user_id) VALUES ($2, '00000000-0000-4000-8000-0000000000aa', $1)", [w.sam.id, bot]]];
  const noGmail = [["DELETE FROM connections WHERE id = '00000000-0000-4000-8000-0000000000aa'", []]];
  const both = [["INSERT INTO folder_bots_ever (folder_id, bot_id) VALUES ($1, $2), ($1, $3) ON CONFLICT DO NOTHING", [folder.id, w.sam.bots.scout, w.sam.bots.writer]]];
  const changes = {
    'not known': [[['UPDATE bots SET mail_unknown = true WHERE id = $1', scout]], [['UPDATE bots SET mail_unknown = false WHERE id = $1', scout]]],
    'had mail': [[['UPDATE runs SET had_mail = true WHERE id = $1', [w.runId]]], [['UPDATE runs SET had_mail = false WHERE id = $1', [w.runId]]]],
    'Gmail on': [gmail(w.sam.bots.scout), noGmail],
    'a folder with one that has Gmail': [[...both, ...gmail(w.sam.bots.writer)], noGmail],
    'a new token': [[['UPDATE bot_discord_apps SET version = 5 WHERE bot_id = $1', scout]], [['UPDATE bot_discord_apps SET version = 4 WHERE bot_id = $1', scout]]],
    silent: [[["INSERT INTO quiet_channels (bot_id, surface, channel_id, name) VALUES ($1, 'discord', 'C7', 'x')", scout]], [['DELETE FROM quiet_channels WHERE bot_id = $1', scout]]],
    'the app is off': [[["UPDATE bot_discord_apps SET status = 'broken' WHERE bot_id = $1", scout]], [["UPDATE bot_discord_apps SET status = 'ok' WHERE bot_id = $1", scout]]],
  };
  for (const [what, [on, off]] of Object.entries(changes)) {
    for (const q of on) await w.db.query(...q);
    assert.deepEqual([await w.open(id), await w.answer(id, true, key), await w.answer(id, false, key)], [null, null, null], what);
    for (const q of off) await w.db.query(...q);
    assert.ok((await w.open(id)).buttons, `${what}, and back`);
  }
  // The same app with a new token, and pressed through that one: what was asked through the old one is answered elsewhere.
  await w.db.query('UPDATE bot_discord_apps SET version = 5');
  assert.deepEqual([await w.open(id, { gen: 5 }), await w.answer(id, true, key, { gen: 5 }), await w.answer(id, false, key, { gen: 5 })], [null, null, null]);
  await w.db.query('UPDATE bot_discord_apps SET version = 4');
  await w.db.query("INSERT INTO quiet_channels (bot_id, surface, channel_id, name) VALUES ($1, 'discord', 'C8', 'x')", scout);
  assert.ok((await w.open(id)).buttons, 'silent in another channel');
  await startPeople(w.db, { owner: 'slack:UOWNER', workspaceId: 'T1', app: 'A1', generation: 'g1', first: { people: ['slack:USAM'], tools: ['slack:USAM'] } });
  await w.db.query("DELETE FROM people WHERE person = 'slack:USAM'");
  assert.deepEqual([await w.open(id), await w.answer(id, true, key)], [null, null], 'taken off the list');
  assert.equal((await w.pending()).length, 1);
  await w.db.query("INSERT INTO people (person, tools) VALUES ('slack:USAM', false)");
  assert.equal(await w.answer(id, false, key), 'declined');
  await done;
});

test('what the database asks about mail is what the worker asks before it posts a note', () => {
  const of = { userId: 'a.user_id', botId: 'a.bot_id', runId: 'a.run_id' };
  assert.equal(NOTE_MAIL, `(${readsMailSql(of)} OR ${knowsMailSql(of)})`, 'changed in one place: the other needs a migration');
});

test('access ends, the app changes or Gmail is turned on as a private card is pressed, on two connections: before the press or after it', { skip: !process.env.TEST_DATABASE_URL && 'needs two connections', timeout: 30_000 }, async (t) => {
  const w = await inRoom(t);
  await startPeople(w.db, { owner: 'slack:UOWNER', workspaceId: 'T1', app: 'A1', generation: 'g1', first: { people: ['slack:USAM'], tools: ['slack:USAM'] } });
  const wait = (ms) => new Promise((r) => { setTimeout(r, ms); });
  const scout = w.sam.bots.scout;
  const ways = {
    'taken off the list': [["SELECT pg_advisory_xact_lock('people_policy'::regclass::oid::bigint)", []], ["DELETE FROM people WHERE person = 'slack:USAM'", []], ["INSERT INTO people (person, tools) VALUES ('slack:USAM', true)", []]],
    'a new token': [['SELECT 1 FROM bot_discord_apps WHERE bot_id = $1 FOR UPDATE', [scout]], ['UPDATE bot_discord_apps SET version = 5 WHERE bot_id = $1', [scout]], ['UPDATE bot_discord_apps SET version = 4 WHERE bot_id = $1', [scout]]],
    'made silent there': [['SELECT 1 FROM bots WHERE id = $1 FOR UPDATE', [scout]], ["INSERT INTO quiet_channels (bot_id, surface, channel_id, name) VALUES ($1, 'discord', 'C7', 'x')", [scout]], ['DELETE FROM quiet_channels WHERE bot_id = $1', [scout]]],
    mail: [null, ['UPDATE runs SET had_mail = true WHERE id = $1', [w.runId]], ['UPDATE runs SET had_mail = false WHERE id = $1', [w.runId]]],
  };
  // What it says is given as everything is once a change of that list is through: a silence saved meanwhile counts too.
  const offList = ways['taken off the list'];
  for (const [what, change, undo] of [['taken off the list', offList[1], offList[2]], ['made silent meanwhile', ways['made silent there'][1], ways['made silent there'][2]]]) {
    const { done, id } = await w.ask();
    await w.out();
    await w.approvals.takeNote(['discord']);
    await w.approvals.noteSent(id, NOTE_REF);
    const key = keyOf(await w.open(id));
    let seen;
    await w.db.transaction(async (tx) => {
      await tx.query(...offList[0]);
      seen = w.open(id);
      await wait(300);
      if (change === offList[1]) await tx.query(...change); else await w.db.transaction((other) => other.query(...change)); // through another connection
    });
    assert.equal(await seen, null, `${what}: not shown`);
    await w.db.query(...undo);
    assert.equal(await w.answer(id, false, key), 'declined');
    await done;
  }
  // Its time ran out while it waited for that list: then it is over, and says nothing of what was asked.
  {
    const { done, id } = await w.ask();
    await w.out();
    await w.approvals.takeNote(['discord']);
    await w.approvals.noteSent(id, NOTE_REF);
    await w.db.query("UPDATE tool_approvals SET expires_at = clock_timestamp() + interval '400 ms' WHERE id = $1", [id]);
    let seen;
    await w.db.transaction(async (tx) => { await tx.query(...offList[0]); seen = w.open(id); await wait(700); });
    const card = await seen;
    assert.ok(card.text && !card.buttons && !/say hi/i.test(card.text), JSON.stringify(card));
    await done; // the call gave up by itself
  }
  for (const [what, [lock, change, undo]] of Object.entries(ways)) {
    const { done, id } = await w.ask();
    await w.out();
    await w.approvals.takeNote(['discord']);
    await w.approvals.noteSent(id, NOTE_REF);
    const key = keyOf(await w.open(id));
    const held = ['SELECT 1 FROM tool_approvals WHERE id = $1 FOR UPDATE', [id]];
    let press;
    // The change came first, and the press waited for it.
    await w.db.transaction(async (tx) => { await tx.query(...(lock ?? held)); press = w.answer(id, true, key); await wait(300); await tx.query(...change); });
    assert.equal(await press, null, what);
    assert.equal((await w.pending()).length, 1, `${what}: still waiting`);
    await w.db.query(...undo);
    if (lock) { // The press came first: the change waits until it is done.
      let changed = false;
      let other;
      await w.db.transaction(async (tx) => {
        await tx.query(...held);
        press = w.answer(id, false, key);
        await wait(300);
        other = w.db.transaction(async (x) => { await x.query(...lock); await x.query(...change); }).then(() => { changed = true; });
        await wait(300);
        assert.equal(changed, false, `${what}: waits for the press`);
      });
      assert.equal(await press, 'declined');
      await other;
      await w.db.query(...undo);
    } else assert.equal(await w.answer(id, false, key), 'declined');
    await done;
  }
});

test('the channel gets no note for what may have words of mail, a private answer, a guest, news, or another account; nor when it is over', async (t) => {
  const w = await inRoom(t);
  const { done, id } = await w.ask();
  await w.out();
  const undo = [
    ['mail', 'UPDATE bots SET mail_unknown = true WHERE id = $1', 'UPDATE bots SET mail_unknown = false WHERE id = $1', [w.sam.bots.scout]],
    ['private', "UPDATE runs SET reply_to = reply_to || '{\"private\":true}' WHERE id = $1", "UPDATE runs SET reply_to = reply_to - 'private' WHERE id = $1", [w.runId]],
    ['news', "UPDATE runs SET trigger_kind = 'schedule' WHERE id = $1", "UPDATE runs SET trigger_kind = 'message' WHERE id = $1", [w.runId]],
    ['somebody else', "UPDATE runs SET reply_to = reply_to || '{\"externalUserId\":\"DKIM\"}' WHERE id = $1", "UPDATE runs SET reply_to = reply_to || '{\"externalUserId\":\"DSAM\"}' WHERE id = $1", [w.runId]],
    ['unlinked', "DELETE FROM identities WHERE user_id = $1 AND surface = 'discord'", "INSERT INTO identities (user_id, surface, workspace_id, external_user_id) VALUES ($1, 'discord', 'G0', 'DSAM')", [w.sam.id]],
  ];
  for (const [what, on, off, of] of undo) {
    await w.db.query(on, of);
    assert.equal(await w.approvals.takeNote(['discord']), null, what);
    await w.db.query(off, of);
  }
  assert.ok(await w.approvals.takeNote(['discord']));
  for (const [what, on, off, of] of undo) {
    await w.db.query(on, of);
    assert.equal(await w.approvals.noteToSend(id), false, `${what}, as it was on its way`);
    await w.db.query(off, of);
  }
  assert.equal(await w.approvals.noteToSend(id), true);
  await w.approvals.noteSent(id, NOTE_REF);
  const key = keyOf(await w.open(id));
  const [, on, off, of] = undo.at(-1);
  await w.db.query(on, of);
  assert.deepEqual([await w.open(id), await w.answer(id, true, key)], [null, null], 'not their account there any more');
  await w.db.query(off, of);
  await w.approvals.cancel(id);
  await done;
  assert.ok((await w.answer(id, true, key)) && sent(w).length === 0);
  const b = await w.ask();
  await w.out();
  await w.approvals.cancel(b.id);
  await b.done;
  assert.equal(await w.approvals.takeNote(['discord']), null, 'over');
});

/** The same in a Slack channel: through the shared app, or one of the bot's own. */
async function inSlack(t, own) {
  const w = await everywhere(t);
  const place = { surface: 'slack', workspaceId: 'T1', externalUserId: 'USAM', channelId: 'C7', threadId: '5.5', ...(own && { via: 'slack:A321', gen: 4, botId: w.sam.bots.scout, userId: w.sam.id }) };
  await answersIn(w, place);
  await w.db.query("INSERT INTO bot_slack_apps (bot_id, user_id, app_id, team_id, bot_user_id, app_name, version, channels) VALUES ($1, $2, 'A321', 'T1', 'UBOT', 'App', 4, $3)", [w.sam.bots.scout, w.sam.id, own]);
  const by = { userId: w.sam.id, surface: 'slack', workspaceId: 'T1', actor: 'USAM', ...(own && { via: 'slack:A321', gen: 4 }) };
  const gate = createApprovals({ db: asService(w.db, 'gateway') });
  return Object.assign(w, { place, answer: (id, yes, key, no = {}) => gate.answerNote(id, yes, key, { ...by, ...no }), ask: async () => { const done = callOf(w); const { id } = await w.waitFor(); await w.out(); return { done, id }; } });
}

for (const own of [false, true]) {
  test(`asked in a Slack channel, ${own ? 'the bot has its own app' : 'the shared app'}: who asked gets the card itself there, alone, and the first answer counts`, async (t) => {
    const w = await inSlack(t, own);
    const shown = [];
    const logged = [];
    const channels = (on) => w.db.query('UPDATE bot_slack_apps SET channels = $1', [on]);
    let onTheWay = async () => {};
    let allowed = true;
    const plain = { card: async () => assert.fail('no card'), edit: async () => {} };
    const surface = { ...plain, async cardAlone(to, text, buttons, { check, last }) { await check(); await onTheWay(); await last(); shown.push({ to, text, buttons }); } };
    const surfaces = { slack: own ? plain : surface, discord: plain, web: plain };
    const look = async () => { const s = createToolCards({ surfaces, surfaceOf: async (to) => (to.via === 'slack:A321' ? surface : surfaces[to.surface]), allowed: async () => allowed, log: (...a) => logged.push(a), db: asService(w.db, 'worker') }); s.tick(); await new Promise((r) => { setTimeout(r, 400); }); };
    const unsure = [];
    for (const yes of [true, false]) {
      w.server.calls.length = 0;
      shown.length = 0;
      const { done, id } = await w.ask();
      await look();
      await look();
      assert.equal(shown.length, 1, 'once');
      const [{ to, text, buttons }] = shown;
      assert.deepEqual([to.channelId, to.threadId, to.externalUserId], ['C7', '5.5', 'USAM']);
      assert.match(text, /"title": "Fix it"/);
      unsure.push(text.endsWith(UNSURE));
      const key = keyOf({ buttons });
      assert.deepEqual(buttons.map((b) => b.action), [`tool:in-ok:${id}:${key}`, `tool:in-no:${id}:${key}`]);
      const wrong = [{ userId: w.kim.id }, { actor: 'UKIM' }, { workspaceId: 'T2' }, { surface: 'discord' }, { via: 'slack:A322', gen: 4 }, { via: 'discord:321', gen: 4 }, own ? { gen: 3 } : { via: 'slack:A321', gen: 4 }, ...(own ? [{ via: undefined, gen: undefined }] : [])];
      for (const no of wrong) assert.equal(await w.answer(id, true, key, no), null, JSON.stringify(no));
      assert.equal(await w.answer(id, true, id), null, 'without its key');
      assert.equal((await w.pending()).length, 1);
      assert.equal(await w.answer(id, yes, key), yes ? 'approved' : 'declined');
      await done;
      assert.equal(sent(w).length, yes ? 1 : 0);
      assert.equal(await w.press('discord', id, !yes), yes ? 'sent' : 'declined');
      assert.equal(await w.answer(id, !yes, key), yes ? 'sent' : 'declined', 'a card that is still there says what it came to');
      assert.deepEqual(await w.approvals.notesToClose(), [], 'nothing that could be changed');
    }
    assert.deepEqual(unsure, [own, false], 'until a button of that app has reached us');
    // Not where the bot may not write any more, nor for somebody who isn't on the list any more.
    shown.length = 0;
    const offs = [async () => { allowed = false; }];
    if (own) offs.unshift(() => channels(false), async () => { await channels(true); onTheWay = () => channels(false); }, async () => { await channels(true); onTheWay = () => w.db.query('UPDATE bot_slack_apps SET version = 5'); }, async () => { await w.db.query('UPDATE bot_slack_apps SET version = 4'); onTheWay = async () => { allowed = false; }; }, async () => { onTheWay = async () => {}; allowed = false; });
    for (const off of offs) {
      await off();
      const { done, id } = await w.ask();
      await look();
      assert.deepEqual(shown, []);
      assert.equal(await w.press('discord', id, false), 'declined');
      await done;
    }
  });
}

test('in Slack too: nothing in the channel for a bot that can have words of mail, and no answer there through an app that is off, changed or another bot\'s', async (t) => {
  const w = await inSlack(t, true);
  const key = async () => { assert.ok(await w.approvals.takeNote(['slack'])); return keyOf(await w.approvals.noteCard((await w.pending())[0].id)); };
  const a = await w.ask();
  const k = await key();
  for (const [off, on] of [["status = 'broken'", "status = 'ok'"], ['version = 5', 'version = 4'], ["team_id = 'T9'", "team_id = 'T1', channels = true"], ['channels = false', 'channels = true'], [`bot_id = '${w.sam.bots.other ?? (await w.db.query("INSERT INTO bots (user_id, name, job) VALUES ($1, 'second', 'x') RETURNING id", [w.sam.id])).rows[0].id}'`, `bot_id = '${w.sam.bots.scout}'`]]) {
    await w.db.query(`UPDATE bot_slack_apps SET ${off}`);
    assert.equal(await w.answer(a.id, true, k), null, off);
    await w.db.query(`UPDATE bot_slack_apps SET ${on}`);
  }
  await w.db.query('UPDATE bot_slack_apps SET version = 5');
  assert.equal(await w.answer(a.id, true, k, { gen: 5 }), null, 'a new token since, and pressed through that one');
  await w.db.query('UPDATE bot_slack_apps SET version = 4');
  await w.db.query("INSERT INTO quiet_channels (bot_id, surface, channel_id, name) VALUES ($1, 'slack', 'C7', 'x')", [w.sam.bots.scout]);
  assert.equal(await w.answer(a.id, true, k), null, 'made silent there since');
  await w.db.query('DELETE FROM quiet_channels');
  assert.equal((await w.db.query('SELECT buttons_app FROM bot_slack_apps')).rows[0].buttons_app, null, 'a press that counted for nothing says nothing of the app');
  await w.db.query('UPDATE bots SET mail_unknown = true WHERE id = $1', [w.sam.bots.scout]);
  assert.equal(await w.answer(a.id, true, k), null, 'since then it may have mail');
  assert.equal(await w.press((await w.counts())[0].card_surface, a.id, false), 'declined', 'on its first card it still can be');
  await a.done;
  const b = await w.ask();
  assert.equal(await w.approvals.takeNote(['slack']), null);
  assert.equal(await w.press((await w.counts())[0].card_surface, b.id, false), 'declined');
  await b.done;
});

for (const [what, off] of [['is unlinked', "status = 'disabled', version = 5"], ['stops answering in channels', 'channels = false']]) test(`a bot's own Slack app ${what} while the card in the channel is pressed, on two connections: nothing is decided`, { skip: !process.env.TEST_DATABASE_URL && 'needs two connections', timeout: 30_000 }, async (t) => {
  const w = await inSlack(t, true);
  const { done, id } = await w.ask();
  await w.approvals.takeNote(['slack']);
  const key = keyOf(await w.approvals.noteCard(id));
  let press;
  await w.db.transaction(async (tx) => {
    await tx.query(`UPDATE bot_slack_apps SET ${off}`);
    press = w.answer(id, true, key);
    await new Promise((r) => { setTimeout(r, 300); });
  });
  assert.equal(await press, null);
  assert.equal((await w.pending()).length, 1);
  assert.equal(await w.press('discord', id, false), 'declined');
  await done;
});

test('the worker posts the note under its own rights, says nothing of the request in the channel, and changes it once it is over', async (t) => {
  const w = await inRoom(t);
  const worker = asService(w.db, 'worker');
  const room = [];
  const logged = [];
  let fails = null;
  const plain = (name) => ({ quiet: true, appId: { slack: 'A1', discord: 'A2', web: 'page' }[name], card: async (to, text, buttons, { check }) => { await check(); return w.at[name].message; }, edit: async () => {} });
  const surfaces = { slack: plain('slack'), discord: plain('discord'), web: plain('web'), 'discord:321': { aside() {},
    async card(to, text, buttons, { check }) { await check(); await hold; if (fails) throw fails; room.push(['card', to, text, buttons]); return NOTE_REF; },
    async edit(ref, text) { if (fails) throw fails; room.push(['edit', ref, text]); } } };
  let hold = null; // a channel that is slow
  const tick = () => new Promise((resolve, reject) => {
    const late = setTimeout(() => reject(new Error('the step is not through')), 20_000);
    const left = new Set(hold ? ['DELETE FROM tool_cards'] : ['DELETE FROM tool_cards', 'notes']);
    const seen = (what) => { if (left.delete(what) && !left.size) { clearTimeout(late); setTimeout(resolve, 50); } };
    createToolCards({ surfaces, surfaceOf: async (to) => (to.via ? surfaces[to.via] : surfaces[to.surface]), allowed: async () => true, log: (...a) => logged.push(a),
      db: { ...worker, query: async (sql, params) => { const r = await worker.query(sql, params); if (sql.startsWith('DELETE FROM tool_cards')) seen('DELETE FROM tool_cards'); if (sql.startsWith('SELECT n.approval_id') && !r.rows.length) seen('notes'); if (sql.startsWith('UPDATE tool_notes SET closed_at') || (sql.startsWith('SELECT n.approval_id') && fails)) setTimeout(seen, 50, 'notes'); return r; } } }).tick();
  });
  const { done, id } = await w.ask();
  await tick();
  await tick();
  assert.deepEqual(logged, []);
  assert.deepEqual(room, [['card', w.room, NOTE.waits, [{ action: `tool:see:${id}`, label: 'Show me' }]]]);
  assert.ok(!/create_note|Fix it|keyed|scout/i.test(NOTE.waits + NOTE.over));
  assert.equal(await w.press('slack', id, true), 'approved');
  await done;
  fails = new Error('down');
  await tick();
  assert.equal(room.length, 1);
  fails = null;
  await tick();
  await tick();
  assert.deepEqual(room.slice(1), [['edit', NOTE_REF, NOTE.over]], 'not what was decided: others read it');
  // A note that cannot be posted or changed holds nothing up, and isn't posted twice.
  fails = Object.assign(new Error('no'), { refused: true });
  const b = await w.ask();
  await tick();
  fails = null;
  await tick();
  assert.equal(room.length, 2);
  assert.equal(await w.press('slack', b.id, false), 'declined');
  await b.done;
  const c = await w.ask();
  await tick();
  assert.equal(room.length, 3);
  assert.equal(await w.press('slack', c.id, false), 'declined');
  await c.done;
  fails = Object.assign(new Error('gone'), { gone: true });
  await tick();
  assert.deepEqual(await w.approvals.notesToClose(), []);
  assert.deepEqual(logged.map(([what]) => what), ['note in a channel not closed', 'note in a channel not delivered']);
  // A slow channel holds up no card in a direct message.
  fails = null;
  let go;
  hold = new Promise((r) => { go = r; });
  const slow = await w.ask();
  await tick();
  assert.deepEqual([room.length, (await w.counts()).filter((c) => c.card_ref).length], [3, 1]);
  assert.equal(await w.press('slack', slow.id, false), 'declined');
  await slow.done;
  await tick();
  assert.deepEqual(await w.approvals.toClose(), [], 'and they are changed meanwhile');
  go();
  hold = null;
  await new Promise((r) => { setTimeout(r, 100); });
  await tick();
  room.length = 3;
  // Without a way to show it to one person alone, nothing goes out.
  delete surfaces['discord:321'].aside;
  fails = null;
  const d = await w.ask();
  await tick();
  assert.equal(room.length, 3);
  await w.approvals.cancel(d.id);
  await d.done;
});

test('of answers given at once in several places one counts', async (t) => {
  const w = await everywhere(t);
  for (let i = 0; i < 4; i++) {
    w.server.calls.length = 0;
    const done = callOf(w);
    const { id } = await w.waitFor();
    await w.out();
    const got = await Promise.all([w.press('web', id, true), w.press('slack', id, false), w.press('discord', id, true)]);
    await done;
    const { rows: [r] } = await w.db.query('SELECT status FROM tool_approvals WHERE id = $1', [id]);
    assert.ok(['declined', 'consumed'].includes(r.status));
    assert.equal(sent(w).length, r.status === 'consumed' ? 1 : 0);
    assert.ok(got.every((x) => (r.status === 'declined' ? x === 'declined' : ['approved', 'sent', 'sending'].includes(x))), `${r.status}: ${got}`);
  }
});

test('a No on another card than the first is a No, and it is said on all', async (t) => {
  const w = await everywhere(t);
  const done = callOf(w);
  const { id } = await w.waitFor();
  await w.out();
  assert.equal(await w.press('discord', id, false), 'declined');
  await done;
  assert.equal(sent(w).length, 0);
  assert.equal(await w.press('web', id, true), 'declined');
  assert.deepEqual((await w.approvals.toClose()).map((c) => [c.status]), [['declined'], ['declined'], ['declined']]);
});

test('a card in a direct message that is not its owner\'s any more answers nothing', async (t) => {
  const w = await everywhere(t);
  const done = callOf(w);
  const { id } = await w.waitFor();
  await w.out();
  const copy = (await w.db.query('SELECT surface FROM tool_cards WHERE approval_id = $1', [id])).rows.map((r) => r.surface);
  assert.equal(copy.length, 2);
  const counts = await w.counts();
  await w.db.query('UPDATE owner_dms SET verif = gen_random_uuid() WHERE surface = $1', [copy[0]]);
  assert.equal(await w.press(copy[0], id, true), 'over', 'seen again since: the card is from before');
  await w.db.query('DELETE FROM owner_dms WHERE surface = $1', [copy[1]]);
  assert.equal(await w.press(copy[1], id, true), 'over');
  assert.deepEqual(await w.counts(), counts);
  assert.equal((await w.pending()).length, 1);
  await w.approvals.cancel(id);
  await done;
  assert.equal(sent(w).length, 0);
});

test('what may have words of their mail is asked in one place, as before', async (t) => {
  const w = await everywhere(t);
  await w.db.query('UPDATE runs SET had_mail = true WHERE id = $1', [w.runId]);
  const done = callOf(w);
  const { id } = await w.waitFor();
  const went = await w.out();
  assert.equal(went.length, 1);
  for (const place of Object.keys(w.at).filter((p) => p !== went[0][0])) assert.equal(await w.press(place, id, true), null);
  assert.equal(await w.press(went[0][0], id, false), 'declined');
  await done;
  // It read mail between two cards: no more go out.
  await w.db.query('UPDATE runs SET had_mail = false WHERE id = $1', [w.runId]);
  const again = callOf(w);
  const { id: next } = await w.waitFor();
  const first = await w.approvals.takeCard();
  await w.approvals.cardSent(next, first.try, { surface: first.to[0].surface, workspaceId: first.to[0].workspaceId, actor: first.to[0].externalUserId, app: first.to[0].app, verif: first.to[0].verif }, w.at[first.to[0].surface].message);
  const copy = await w.approvals.takeCopy();
  assert.ok(await w.approvals.copyToSend(copy, copy.to[0]));
  await w.db.query('UPDATE runs SET had_mail = true WHERE id = $1', [w.runId]);
  assert.equal(await w.approvals.copyToSend(copy, copy.to[0]), false);
  assert.equal(await w.approvals.takeCopy(), null);
  await w.approvals.cancel(next);
  await again;
});

test('a bot that could read mail once keeps to one card, also in a later run with Gmail off, and so does a bot that got something from it', async (t) => {
  const w = await everywhere(t);
  const { scout, writer } = w.sam.bots;
  const one = async (sql, args) => (await w.db.query(`${sql} RETURNING id`, args)).rows[0].id;
  const ranOnce = (bot, mail, from = null) => one("INSERT INTO runs (user_id, bot_id, trigger_kind, status, had_mail, handed_from) VALUES ($1, $2, 'task', 'succeeded', $3, $4)", [w.sam.id, bot, mail, from]);
  const places = async () => {
    const done = callOf(w);
    const { id } = await w.waitFor();
    const went = (await w.out()).length;
    await w.approvals.cancel(id);
    await done;
    return went;
  };
  await ranOnce(scout, false);
  await ranOnce(writer, true);
  assert.equal(await places(), 3, 'mail of a bot it has nothing to do with');
  // An earlier run of its own. Gmail is not on for it, and the run that asks got at no mail.
  const before = await ranOnce(scout, true);
  assert.equal((await w.db.query("SELECT 1 FROM bot_connections b JOIN connections c ON c.id = b.connection_id WHERE b.bot_id = $1 AND c.host = 'gmailmcp.googleapis.com'", [scout])).rows.length, 0);
  assert.equal(await places(), 1);
  await w.db.query('UPDATE runs SET had_mail = false WHERE id = $1', [before]);
  assert.equal(await places(), 3);
  // It may have read mail before that was kept: nobody knows, so that counts the same.
  await w.db.query('UPDATE bots SET mail_unknown = true WHERE id = $1', [scout]);
  assert.equal(await places(), 1);
  await w.db.query('UPDATE bots SET mail_unknown = false WHERE id = $1', [scout]);
  assert.equal(await places(), 3);
  // Work handed over in an earlier run, by a bot that got it from one with mail.
  const helper = await one('INSERT INTO bots (user_id, name) VALUES ($1, $2)', [w.sam.id, 'helper']);
  const handed = await ranOnce(scout, false, await ranOnce(helper, false));
  assert.equal(await places(), 3);
  const further = await ranOnce(helper, false, await ranOnce(writer, false));
  assert.equal(await places(), 1);
  await w.db.query('UPDATE runs SET handed_from = NULL WHERE id = ANY($1::uuid[])', [[handed, further]]);
  assert.equal(await places(), 3);
  // A folder both had, deleted since.
  const folder = await one('INSERT INTO shared_folders (user_id, name, deleted_at) VALUES ($1, $2, now())', [w.sam.id, 'plans']);
  for (const bot of [scout, writer]) await w.db.query('INSERT INTO shared_folder_bots (folder_id, bot_id, user_id) VALUES ($1, $2, $3)', [folder, bot, w.sam.id]);
  assert.equal(await places(), 1);
  // And taken out of it, and the folder gone altogether: what it read there it may still know.
  await w.db.query('DELETE FROM shared_folder_bots WHERE bot_id = $1', [writer]);
  assert.equal(await places(), 1);
  await w.db.query('DELETE FROM shared_folders');
  assert.equal(await places(), 1);
});

test('what changes while the list of people is asked about still stops another card: an answer, an unlinked account, mail', async (t) => {
  const CHANGES = [
    ['answered', (w, tx, id) => tx.query("UPDATE tool_approvals SET status = 'declined' WHERE id = $1", [id])],
    ['unlinked', (w, tx, id, who) => tx.query('DELETE FROM owner_dms WHERE surface = $1', [who.surface])],
    ['mail', (w, tx) => tx.query('UPDATE runs SET had_mail = true WHERE id = $1', [w.runId])],
    // Over since this began, and by now() it isn't.
    ['too late', (w, tx, id) => tx.query('UPDATE tool_approvals SET expires_at = clock_timestamp() WHERE id = $1', [id])],
    ['its access is over', (w, tx) => tx.query('UPDATE relay_grants SET expires_at = clock_timestamp()')],
    ['its run is over', (w, tx) => tx.query('UPDATE runs SET lease_until = clock_timestamp() WHERE id = $1', [w.runId])],
    ['nothing', async () => {}],
  ];
  // nth: which card waits. The deadlines are the first one's too.
  for (const [what, change, nth] of [...CHANGES.map((c) => [...c, 1]), ...CHANGES.filter(([what]) => /too late|is over/.test(what)).map((c) => [...c, 0])]) {
    const w = await everywhere(t);
    const shown = [];
    let sending = false;
    const surfaces = Object.fromEntries(Object.entries({ slack: 'A1', discord: 'A2', web: 'page' }).map(([name, appId]) => [name, { appId, quiet: true,
      async card(to, text, buttons, { check }) { sending = true; try { await check(); } finally { sending = false; } shown.push(name); return w.at[name].message; },
      async edit() {} }]));
    const done = callOf(w);
    const { id } = await w.waitFor();
    await new Promise((resolve, reject) => {
      const late = setTimeout(() => reject(new Error('the step is not through')), 20_000);
      const through = () => { clearTimeout(late); resolve(); };
      createToolCards({ surfaces, log: (event) => { if (event === 'tool cards failed') reject(new Error(event)); },
        allowed: async (who, tx = w.db) => { if (sending && shown.length === nth) await change(w, tx, id, who); return true; },
        db: { transaction: (fn) => w.db.transaction(fn), query: async (sql, params) => { const r = await w.db.query(sql, params); if (sql.startsWith('DELETE FROM tool_cards')) through(); return r; } } }).tick();
    });
    assert.equal(shown.length, what === 'nothing' ? 3 : nth, `${what}, card ${nth + 1}`);
    await w.approvals.cancel(id);
    await done;
  }
});

test('where the first card does not go out the next place is tried, and another card that fails is tried again, five times at most', async (t) => {
  const w = await everywhere(t);
  const done = callOf(w);
  const { id } = await w.waitFor();
  const later = () => w.db.query("UPDATE tool_approvals SET card_after = now() WHERE id = $1", [id]);
  const firsts = [];
  for (let i = 0; i < 3; i++) { const c = await w.approvals.takeCard(); firsts.push(c.to[0].surface); assert.equal(c.to.length, 3); assert.equal(await w.approvals.takeCopy(), null, 'not before the first is out'); await later(); }
  assert.deepEqual([...firsts].sort(), ['discord', 'slack', 'web']);
  const c = await w.approvals.takeCard();
  const [to] = c.to;
  await w.approvals.cardSent(id, c.try, { surface: to.surface, workspaceId: to.workspaceId, actor: to.externalUserId, app: to.app, verif: to.verif }, w.at[to.surface].message);
  const tries = [];
  for (let i = 0; i < 6; i++) {
    for (let x; (x = await w.approvals.takeCopy());) tries.push(x);
    await w.db.query('UPDATE tool_cards SET after = now()');
  }
  assert.equal(tries.length, 10, 'two others, five times each');
  const [old] = tries;
  const who = { ...old.to[0], actor: old.to[0].externalUserId };
  assert.equal(await w.approvals.copyToSend(old, old.to[0]), false, 'an older try sends nothing');
  assert.equal(await w.approvals.copySent(id, 1, who, { channelId: 'x' }), false);
  // It was answered while the last one was on its way: that card is told too.
  assert.equal(await w.press(to.surface, id, false), 'declined');
  assert.equal(await w.approvals.copyToSend({ id, try: 5 }, old.to[0]), false);
  assert.equal(await w.approvals.copySent(id, 5, who, w.at[who.surface].message), true);
  assert.deepEqual((await w.approvals.toClose()).map((x) => x.surface).sort(), [to.surface, who.surface].sort());
  await done;
});

test('the worker sends the card to each place under its own rights, also when one is broken or not on the list, and writes on all how it ended', async (t) => {
  const w = await everywhere(t);
  const [worker, gateway] = ['worker', 'gateway'].map((who) => asService(w.db, who));
  const shown = {};
  const logged = [];
  let broken = null;
  const surfaces = Object.fromEntries(Object.entries({ slack: 'A1', discord: 'A2', web: 'page' }).map(([name, appId]) => [name, { appId, quiet: true,
    async card(to, text, buttons, { check }) { await check(); if (broken === name) throw new Error('down'); shown[name] = { to: to.channelId, text, buttons }; return w.at[name].message; },
    async edit(ref, text) { assert.deepEqual(ref, w.at[name].message); shown[name].text = text; } }]));
  const tick = async (refused) => {
    await new Promise((resolve, reject) => {
      const through = () => { clearTimeout(late); resolve(); };
      const late = setTimeout(() => reject(new Error('the step is not through')), 20_000);
      createToolCards({ surfaces, allowed: async (who) => who.surface !== refused, log: (...a) => { logged.push(a); if (a[0] === 'tool cards failed') through(); },
        db: { ...worker, query: async (sql, params) => { const r = await worker.query(sql, params); if (sql.startsWith('DELETE FROM tool_cards')) through(); return r; } } }).tick();
    });
  };
  const done = callOf(w);
  const { id } = await w.waitFor();
  broken = 'discord';
  await tick();
  if (!Object.keys(shown).length) { await w.db.query('UPDATE tool_approvals SET card_after = now()'); await tick(); } // the broken one was the first to be tried
  assert.deepEqual(Object.keys(shown).sort(), ['slack', 'web']);
  broken = null;
  await w.db.query('UPDATE tool_cards SET after = now()');
  await tick('discord');
  assert.deepEqual(Object.keys(shown).sort(), ['slack', 'web'], 'that account is not on the list');
  await w.db.query('UPDATE tool_cards SET after = now()');
  await tick();
  assert.deepEqual(Object.entries(shown).map(([name, c]) => [name, c.to, c.buttons.length]).sort(), ['discord', 'slack', 'web'].map((name) => [name, w.at[name].message.channelId, shown.slack.buttons.length]));
  assert.ok(Object.values(shown).every((c) => c.text === shown.slack.text && /Fix it/.test(c.text)));
  assert.equal(await createApprovals({ db: gateway }).decide({ userId: w.sam.id, id, yes: true, ...w.at.discord }), 'approved');
  await done;
  await tick();
  assert.deepEqual(Object.values(shown).map((c) => c.text), Array(3).fill('Allowed. It was sent once.'));
  assert.ok(logged.every(([what]) => what === 'tool card not delivered'), JSON.stringify(logged));
  assert.equal(sent(w).length, 1);
});

test('Edit and "Don\'t ask again" work on each of the cards', async (t) => {
  const w = await everywhere(t);
  await toolAt(w, LINEAR);
  await answersIn(w, DM);
  const done = callOf(w, { title: 'Fix it', n: 1, to: ['Kim'], description: 'For Sam' }, 'save_issue');
  const { id } = await w.waitFor();
  await w.out();
  const [copy] = (await w.db.query('SELECT surface FROM tool_cards WHERE approval_id = $1', [id])).rows;
  const who = w.at[copy.surface];
  for (const no of [{ actor: 'x' }, { message: { ...who.message, messageId: 'x' } }]) assert.ok(!await openCall(w.db, { ...who, ...no, userId: w.sam.id, id }));
  const changed = await editing(w, id, { a: 'Fix that' }, w.db, who);
  assert.equal(changed, true);
  const row = (await w.pending())[0];
  assert.notEqual(row.id, id);
  assert.deepEqual((await w.out()).map(([to]) => to).sort(), ['discord', 'slack', 'web'], 'the changed one is asked everywhere again');
  assert.equal(await w.press('web', id, true), 'over', 'the old one is');
  const [other] = (await w.db.query('SELECT surface FROM tool_cards WHERE approval_id = $1', [row.id])).rows;
  const them = w.at[other.surface];
  assert.equal((await standing(w, row.id, '1', them)).made, 'made');
  await done;
  assert.deepEqual(sent(w).map((c) => c.m.params.arguments.title), ['Fix that']);
});

test('a change or a rule that is refused on another card leaves the card that counts as it was', async (t) => {
  const w = await everywhere(t);
  await toolAt(w, LINEAR);
  await answersIn(w, DM);
  const done = callOf(w, { title: 'Fix it', n: 1, to: ['Kim'], description: 'For Sam' }, 'save_issue');
  const { id } = await w.waitFor();
  await w.out();
  const before = await w.counts();
  const [copy] = (await w.db.query('SELECT surface FROM tool_cards WHERE approval_id = $1', [id])).rows;
  const { surface, workspaceId, actor } = w.at[copy.surface];
  const who = [w.sam.id, id, surface, workspaceId, actor];
  const change = async (args, changes) => (await w.db.query('SELECT tool_approval_change($1, $2, $3, $4, $5, $6, $7) AS r', [...who, JSON.stringify(args), JSON.stringify(changes)])).rows[0].r;
  const always = async (covers, days) => (await w.db.query('SELECT tool_approval_always($1, $2, $3, $4, $5, $6, $7) AS r', [...who, covers, days])).rows[0].r;
  assert.equal(await change({ n: 2 }, [{ path: ['n'], value: '2' }]), false);
  assert.equal(await always('reading', 1), null, 'not what its owner was told');
  assert.equal(await always('words', 2), null, 'no such time');
  assert.deepEqual(await w.counts(), before);
  assert.equal((await w.db.query('SELECT 1 FROM standing_approvals')).rows.length, 0);
  assert.equal(await always('words', 1), 'made');
  assert.equal((await w.db.query('SELECT card_surface FROM tool_approvals WHERE id = $1', [id])).rows[0].card_surface, surface);
  await done;
});

test('the undo of the other cards waits until each of them is closed: nothing else says where they are', async (t) => {
  const w = await everywhere(t);
  const undo = async () => {
    try { await w.db.transaction(async (tx) => { await tx.exec?.(toolCardsUndoSql()) ?? await tx.query(toolCardsUndoSql()); throw new Error('went through'); }); } catch (err) { return err.message; }
  };
  const done = callOf(w);
  const { id } = await w.waitFor();
  assert.equal(await undo(), 'went through', 'nothing is out');
  await w.out();
  assert.match(await undo(), /may still be open/);
  await w.press('web', id, false);
  await done;
  assert.match(await undo(), /may still be open/, 'decided, and the buttons are still there');
  for (const c of await w.approvals.toClose()) await w.approvals.closed(c);
  assert.equal(await undo(), 'went through');
});

test('a card nobody can be sure is gone is kept for the undo, also after a week, until somebody looked', async (t) => {
  const w = await everywhere(t);
  const undo = async () => {
    try { await w.db.transaction(async (tx) => { await tx.exec?.(toolCardsUndoSql()) ?? await tx.query(toolCardsUndoSql()); throw new Error('went through'); }); } catch (err) { return err.message; }
  };
  const showing = async () => Object.fromEntries((await w.db.query('SELECT surface, showing FROM tool_cards')).rows.map((r) => [r.surface, r.showing.length]));
  const on = {}; // what each service does: with a card, and with taking it off
  const off = [];
  const surfaces = Object.fromEntries(Object.entries({ slack: 'A1', discord: 'A2', web: 'page' }).map(([name, appId]) => [name, { appId, quiet: true,
    async card(to, text, buttons, { check }) { if (on[name] === 'early') throw new Error('not even asked'); await check(); if (on[name]) throw Object.assign(new Error('no answer'), on[name]); return w.at[name].message; },
    async edit() { if (on[`${name} off`]) throw Object.assign(new Error('no'), on[`${name} off`]); off.push(name); } }]));
  const tick = (there = surfaces) => new Promise((resolve, reject) => {
    const late = setTimeout(() => reject(new Error('the step is not through')), 20_000);
    createToolCards({ surfaces: there, allowed: async () => true, log: () => {}, db: { transaction: (fn) => w.db.transaction(fn), query: async (sql, params) => {
      const r = await w.db.query(sql, params);
      if (sql.startsWith('DELETE FROM tool_cards')) { clearTimeout(late); resolve(); }
      return r;
    } } }).tick();
  });
  const old = async () => { await w.db.query("UPDATE tool_approvals SET created_at = created_at - interval '8 days'"); await tick(); };
  const again = async () => { await w.db.query('UPDATE tool_cards SET after = now()'); await tick(); };
  const ask = async (how) => {
    for (const k of Object.keys(on)) delete on[k];
    const done = callOf(w);
    const { id } = await w.waitFor();
    await tick();
    const [first] = (await w.db.query('SELECT card_surface AS s FROM tool_approvals WHERE id = $1', [id])).rows;
    const [a, b] = ['slack', 'discord', 'web'].filter((n) => n !== first.s);
    await w.db.query("UPDATE tool_cards SET ref = NULL, showing = '[]', tries = 1, after = now()"); // as if the other two had been refused
    await how(a, b, id);
    await w.approvals.cancel(id);
    await done;
    await tick();
    return [a, b];
  };

  // Refused, stopped before it was sent, or its message deleted: nothing is there.
  await ask(async (a, b) => { on[a] = { refused: true }; on[b] = 'early'; await again(); assert.deepEqual(await showing(), { [a]: 0, [b]: 0 }); on[a] = on[b] = undefined; on[`${a} off`] = { gone: true }; await again(); assert.deepEqual(await showing(), { [a]: 1, [b]: 1 }); });
  assert.deepEqual(Object.values(await showing()), [0, 0]);
  assert.equal(await undo(), 'went through');
  await old();
  assert.deepEqual(await showing(), {}, 'and the request goes after its week');

  // Sent, and no answer. The next try is out and is taken off: that says nothing of the first.
  const [lost] = await ask(async (a, b) => { on[a] = {}; await again(); on[a] = undefined; await again(); assert.deepEqual(await showing(), { [a]: 2, [b]: 1 }); });
  assert.ok(off.includes(lost));
  assert.equal((await showing())[lost], 1);
  assert.match(await undo(), /may still be open/);
  await old();
  assert.match(await undo(), /may still be open/, 'a week later too');
  assert.equal((await w.db.query('SELECT 1 FROM tool_approvals')).rows.length, 0, 'and nothing of the request itself is kept for it');
  await w.db.query("UPDATE tool_cards SET showing = '[]'");
  assert.equal(await undo(), 'went through', 'somebody looked');
  await old();

  // Its service is switched off, or doesn't let it be changed: it waits for that.
  const { slack, discord, web } = surfaces;
  const all = { slack, discord, web };
  const [away] = await ask(async (a) => { await again(); on[`${a} off`] = {}; delete surfaces[a]; });
  assert.equal((await showing())[away], 1);
  assert.match(await undo(), /may still be open/);
  await tick(all);
  assert.equal((await showing())[away], 1, 'it is there again, and says no');
  delete on[`${away} off`];
  await tick(all);
  assert.equal((await showing())[away], 0);
  assert.equal(await undo(), 'went through');
});

test('a card nobody can be sure is gone keeps its own place, also when a later one in another direct message is answered', async (t) => {
  const w = await everywhere(t);
  const places = async () => (await w.db.query("SELECT s FROM tool_cards, jsonb_array_elements(showing) s ORDER BY s->>'surface', s->>'try'")).rows.map((r) => r.s);
  const sentAs = (to) => ({ surface: to.surface, workspaceId: to.workspaceId, actor: to.externalUserId, app: to.app, verif: to.verif });
  const done = callOf(w);
  const { id } = await w.waitFor();
  const main = await w.approvals.takeCard();
  const first = main.to[0].surface;
  await w.approvals.cardSent(id, main.try, sentAs(main.to[0]), w.at[first].message);
  const lost = await w.approvals.takeCopy(); // sent, and no answer
  const [to] = lost.to;
  const lostAt = { try: 1, surface: to.surface, workspaceId: to.workspaceId, actor: to.externalUserId, channelId: to.channelId };
  assert.deepEqual(await places(), [lostAt]);
  const other = await w.approvals.takeCopy();
  await w.approvals.copyOff(id, other.try, other.to[0]);
  // They wrote to archie from another direct message since: the next try goes there, and that one is answered.
  await w.db.query("UPDATE owner_dms SET channel_id = 'DNEW', verif = gen_random_uuid() WHERE surface = $1", [to.surface]);
  await w.db.query("UPDATE tool_cards SET after = now() WHERE surface = $1", [to.surface]);
  const next = await w.approvals.takeCopy();
  const message = { channelId: 'DNEW', messageId: 'new' };
  assert.deepEqual([next.try, next.to[0].channelId], [2, 'DNEW']);
  assert.ok(await w.approvals.copySent(id, 2, sentAs(next.to[0]), message));
  await w.approvals.copyOff(id, 2, next.to[0]); // it was written down after all: closing it is what ends it
  const nextAt = { ...lostAt, try: 2, ...message, ref: message };
  assert.deepEqual(await places(), [lostAt, nextAt]);
  assert.ok(await w.press(to.surface, id, false, { message }));
  await done;
  assert.equal((await w.db.query('SELECT card_surface AS s FROM tool_approvals')).rows[0].s, to.surface, 'that card counts now');
  const was = w.at[first];
  const wasAt = { surface: first, workspaceId: was.workspaceId, actor: was.actor, channelId: was.message.channelId, messageId: was.message.messageId, ref: was.message };
  const known = (all) => all.map((p) => JSON.stringify(p, Object.keys(p).sort())).sort();
  assert.deepEqual(known(await places()), known([lostAt, nextAt, wasAt]), 'the lost one is still said to be where it went, not where the first card is');
  for (const c of await w.approvals.toClose()) await w.approvals.closed(c);
  assert.deepEqual(await places(), [lostAt], 'the others are off');
  await w.approvals.copyOff(id, 1, to);
  assert.deepEqual(await places(), [], 'the service said no after all, late');
});

test('another card that is out is taken off also when its request went with its tool, and one that may be out stays known', async (t) => {
  const w = await everywhere(t);
  const done = callOf(w);
  const { id } = await w.waitFor();
  const main = await w.approvals.takeCard();
  await w.approvals.cardSent(id, main.try, { surface: main.to[0].surface, workspaceId: main.to[0].workspaceId, actor: main.to[0].externalUserId, app: main.to[0].app, verif: main.to[0].verif }, w.at[main.to[0].surface].message);
  const lost = (await w.approvals.takeCopy()).to[0]; // sent, and no answer
  const other = (await w.out())[0][0];
  const left = async () => (await w.db.query("SELECT surface, showing->0->>'channelId' AS at FROM tool_cards WHERE showing <> '[]'")).rows;
  await w.c.remove(w.sam.id, 'keyed');
  await w.approvals.expire();
  await done;
  await w.c.settled(w.sam.id, await w.c.forSandbox(w.sam.id));
  for (const table of ['connections', 'tool_approvals']) assert.equal((await w.db.query(`SELECT 1 FROM ${table} WHERE user_id = $1`, [w.sam.id])).rows.length, 0, table);
  await w.approvals.sweep();
  assert.equal((await left()).length, 2, 'the request is gone, where its cards are is not');
  const closing = await w.approvals.toClose();
  assert.deepEqual(closing.map((c) => [c.id, c.surface, c.ref, closedText(c)]), [[id, other, w.at[other].message, 'That request is over.']]);
  await w.approvals.closed(closing[0]);
  await w.approvals.sweep();
  assert.deepEqual(await left(), [{ surface: lost.surface, at: lost.channelId }]);
  assert.equal((await w.db.query('SELECT 1 FROM tool_cards')).rows.length, 1, 'the one that is off goes');
  await assert.rejects(w.db.transaction(async (tx) => { await tx.exec?.(toolCardsUndoSql()) ?? await tx.query(toolCardsUndoSql()); }), /may still be open/);
});

test('another card that was answered is taken off also when the request went with its tool right after, and its place goes only then', async (t) => {
  const w = await everywhere(t);
  const places = async () => (await w.db.query("SELECT s->>'surface' AS p FROM tool_cards, jsonb_array_elements(showing) s ORDER BY 1")).rows.map((r) => r.p);
  const undo = () => w.db.transaction(async (tx) => { await tx.exec?.(toolCardsUndoSql()) ?? await tx.query(toolCardsUndoSql()); });
  for (const p of Object.values(w.at)) p.message = { ...p.message, card: true }; // what a service needs to take the buttons off: all of it is kept
  const answered = async () => {
    const done = callOf(w);
    const { id } = await w.waitFor();
    const order = (await w.out()).map(([name]) => name);
    return { id, done, order };
  };
  // As usual: the request is still there. A service that isn't there keeps its card for later, the answered one too.
  const usual = await answered();
  assert.equal(await w.press(usual.order[1], usual.id, false), 'declined');
  await usual.done;
  assert.deepEqual(await places(), [...usual.order].sort(), 'the answered one is still among them');
  assert.ok(!(await w.approvals.toClose(usual.order.filter((name) => name !== usual.order[1]))).some((c) => c.surface === usual.order[1]));
  for (const c of await w.approvals.toClose()) await w.approvals.closed(c);
  assert.deepEqual([await places(), await w.approvals.toClose()], [[], []]);
  // And when the tool is removed before any of them is off.
  const { id, done, order } = await answered();
  assert.equal(await w.press(order[1], id, false), 'declined');
  await done;
  await w.c.remove(w.sam.id, 'keyed');
  await w.c.settled(w.sam.id, await w.c.forSandbox(w.sam.id));
  assert.equal((await w.db.query('SELECT 1 FROM tool_approvals')).rows.length, 0);
  await w.approvals.sweep();
  const closing = await w.approvals.toClose();
  assert.deepEqual(closing.map((c) => [c.surface, c.ref, closedText(c)]).sort(), order.map((name) => [name, w.at[name].message, 'That request is over.']).sort());
  const last = closing.find((c) => c.surface === order[1]);
  for (const c of closing) if (c !== last) await w.approvals.closed(c);
  await w.approvals.sweep();
  assert.deepEqual(await places(), [order[1]]);
  await assert.rejects(undo(), /may still be open/);
  await w.approvals.closed(last);
  await w.approvals.sweep();
  assert.equal((await w.db.query('SELECT 1 FROM tool_cards')).rows.length, 0);
  await undo();
});

test('the first card goes where it was asked and makes the one sound; the others come without one, or only when nobody answers for a while', async (t) => {
  for (const [asked, first] of [['slack', 'slack'], ['discord', 'discord'], ['web', 'web'], [null, 'slack']]) {
    const w = await everywhere(t);
    await w.db.query("UPDATE owner_dms SET verified_at = now() - CASE surface WHEN 'slack' THEN interval '1 hour' ELSE interval '2 hours' END"); // wrote to Slack last
    const done = callOf(w);
    const { id } = await w.waitFor();
    await w.db.query('UPDATE runs SET reply_to = $2 WHERE id = (SELECT run_id FROM tool_approvals WHERE id = $1)', [id, asked && JSON.stringify({ surface: asked, workspaceId: 'any', channelId: 'C1' })]);
    // The worker was away for a while, and they wrote to Slack meanwhile.
    await w.db.query("UPDATE tool_approvals SET created_at = now() - interval '6 minutes', expires_at = now() + interval '7 minutes' WHERE id = $1", [id]);
    await w.db.query("UPDATE owner_dms SET verified_at = now() WHERE surface = 'slack'");
    const went = [];
    const surfaces = Object.fromEntries(Object.entries({ slack: 'A1', discord: 'A2', web: 'page' }).map(([name, appId]) => [name, { appId, quiet: name !== 'slack',
      async card(to, text, buttons, { check, quiet }) {
        await check();
        if (!went.length) await w.db.query("UPDATE tool_approvals SET card_after = card_after - interval '5 minutes' WHERE id = $1", [id]); // it took that long to send
        went.push([name, quiet]);
        return w.at[name].message;
      }, async edit() {} }]));
    const tick = () => new Promise((resolve, reject) => {
      const late = setTimeout(() => reject(new Error('the step is not through')), 20_000);
      createToolCards({ surfaces, allowed: async () => true, log: (event, more) => reject(new Error(`${event} ${JSON.stringify(more)}`)),
        db: { transaction: (fn) => w.db.transaction(fn), query: async (sql, params) => { const r = await w.db.query(sql, params); if (sql.startsWith('DELETE FROM tool_cards')) { clearTimeout(late); resolve(); } return r; } } }).tick();
    });
    await tick();
    assert.deepEqual(went[0], [first, false], `asked in ${asked}`);
    assert.deepEqual(went.slice(1).sort(), ['discord', 'web'].filter((x) => x !== first).map((x) => [x, true]), 'not in Slack, which can\'t do it without a sound');
    const sent = went.length;
    await w.db.query("UPDATE tool_approvals SET card_after = now() - interval '110 seconds' WHERE id = $1", [id]);
    await tick();
    assert.equal(went.length, sent, 'not yet');
    await w.db.query("UPDATE tool_approvals SET card_after = now() - interval '121 seconds' WHERE id = $1", [id]);
    await tick();
    assert.deepEqual(went.slice(sent).map(([name]) => name), first === 'slack' ? [] : ['slack'], 'nobody answered');
    assert.equal(await w.press('web', id, false), 'declined');
    await done;
  }
});

test('another card whose place can not be written down is taken off at once', async (t) => {
  const w = await everywhere(t);
  const cards = [];
  const surfaces = Object.fromEntries(Object.entries({ slack: 'A1', discord: 'A2', web: 'page' }).map(([name, appId]) => [name, { appId, quiet: true,
    async card(to, text, buttons, { check }) { await check(); cards.push(`${name} out`); return w.at[name].message; },
    async edit() { cards.push(`${name} off`); } }]));
  const done = callOf(w);
  const { id } = await w.waitFor();
  await new Promise((resolve, reject) => {
    const late = setTimeout(() => reject(new Error('the step is not through')), 20_000);
    createToolCards({ surfaces, log: () => {}, allowed: async () => true, db: { transaction: (fn) => w.db.transaction(fn), query: async (sql, params) => {
      if (sql.startsWith('UPDATE tool_cards SET ref')) throw new Error('the table is gone');
      const r = await w.db.query(sql, params);
      if (sql.startsWith('DELETE FROM tool_cards')) { clearTimeout(late); resolve(); }
      return r;
    } } }).tick();
  });
  const [first, ...rest] = cards;
  assert.match(first, / out$/);
  assert.equal(rest.length, 4);
  for (let i = 0; i < 4; i += 2) assert.deepEqual(rest.slice(i, i + 2), [rest[i], rest[i].replace(' out', ' off')]);
  assert.deepEqual((await w.db.query('SELECT showing FROM tool_cards')).rows.map((r) => r.showing), [[], []], 'and that is known');
  await w.approvals.cancel(id);
  await done;
});

test('a card for somebody else\'s question does not go out once that question\'s time is over by the clock', async (t) => {
  const w = await forOthers(t);
  const done = w.ask(await w.mintGuest());
  for (let i = 0; i < 400 && !(await w.db.query("SELECT 1 FROM tool_approvals WHERE status = 'pending'")).rows.length; i++) await new Promise((r) => setTimeout(r, 10));
  const c = await w.cards.takeCard(w.linkTo);
  assert.equal(await w.cards.stillToSend(c, c.to[0]), true);
  await assert.rejects(w.db.transaction(async (tx) => {
    assert.equal(await w.cards.stillToSend(c, c.to[0], tx), true);
    await tx.query('UPDATE guest_messages SET lease_until = clock_timestamp()');
    assert.equal((await tx.query('SELECT lease_until > now() AS by_now FROM guest_messages')).rows[0].by_now, true);
    assert.equal(await w.cards.stillToSend(c, c.to[0], tx), false);
    throw new Error('undone');
  }), /undone/);
  await w.approvals.cancel(c.id);
  await done;
});

/** Their tool is this one, so that its calls are among those that can be changed. */
async function toolAt(w, host, path = '/mcp') {
  await w.db.query("UPDATE connections SET url = 'https://' || $2 || $3, host = $2 WHERE id = $1", [w.conn, host, path]);
  w.token = await w.mint();
}
const LINEAR = 'mcp.linear.app';

/** What a form in chat does: opens the call on its card, and saves what was typed. */
async function editing(w, id, values, db = w.db, { message = msg, ...place } = { surface: 'slack', workspaceId: 'T1', actor: 'USAM' }) {
  const who = { userId: w.sam.id, id, ...place };
  const call = await openCall(db, { ...who, message });
  const to = changesOf(call, values);
  return to.errors ?? await changeCall(db, who, to);
}

test('a write whose owner changes its text goes out once with that text, after a yes on a card that shows it; the bot is told', async (t) => {
  const w = await asked(t);
  await toolAt(w, LINEAR);
  await answersIn(w, DM);
  const done = callOf(w, { title: 'Fix it', n: 1e21, to: ['Kim'], description: 'For Sam' }, 'save_issue');
  const row = await w.waitFor();
  assert.deepEqual((await w.deliver()).buttons.map((b) => b.action), ['ok', 'edit', 'always', 'no'].map((x) => `tool:${x}:${row.id}`));
  await w.db.query("UPDATE tool_approvals SET expires_at = now() + interval '90 seconds'");
  assert.equal(await editing(w, row.id, { a: 'Fix it now', b: 'For Ann' }), true);
  const [next] = await w.pending();
  assert.equal(sent(w).length, 0, 'saving sends nothing');
  assert.equal(await w.approvals.decide({ userId: w.sam.id, id: row.id, yes: true, message: msg, surface: 'slack', workspaceId: 'T1', actor: 'USAM' }), 'over', 'the old card allows nothing');
  const [old] = await w.approvals.toClose();
  assert.deepEqual([old.id, closedText(old)], [row.id, 'You changed this request, so nothing was sent. The new one has its own card.']);
  const card = await w.deliver();
  assert.equal(card.id, next.id);
  assert.match(card.text, /"title": "Fix it now"[^]*"Kim"[^]*"For Ann"[^]*in the next 2 minutes/);
  assert.doesNotMatch(card.text, /Sam/);
  assert.match(card.look.after.join(' '), /in the next 2 minutes/);
  assert.equal(await editing(w, next.id, { b: 'For Bo' }), true, 'and once more');
  const last = await w.deliver();
  assert.equal(await w.approvals.decide({ userId: w.sam.id, id: last.id, yes: true, message: msg, surface: 'slack', workspaceId: 'T1', actor: 'USAM' }), 'approved');
  const { json: { result } } = await done;
  const args = { title: 'Fix it now', n: 1e21, to: ['Kim'], description: 'For Bo' };
  assert.deepEqual(sent(w).map((c) => c.m.params), [{ name: 'save_issue', arguments: args }]);
  assert.ok(result.content[0].text.startsWith('Your user changed the text of this request before allowing it, and only that was sent: {') && result.content[0].text.includes('"Fix it now"'));
  assert.ok(result.content.length > 1, 'what the tool said comes after it');
  assert.deepEqual((await w.db.query('SELECT status, outcome FROM tool_approvals ORDER BY created_at, status')).rows.filter((r) => r.outcome), [{ status: 'consumed', outcome: 'sent' }]);
});

test('a changed write that is declined, or whose run ends, is not sent', async (t) => {
  for (const [end, said] of [
    [(w, card) => w.approvals.decide({ userId: w.sam.id, id: card.id, yes: false, message: msg, surface: 'slack', workspaceId: 'T1', actor: 'USAM' }), 'declined'],
    [(w) => w.db.query("UPDATE runs SET status = 'cancelled' WHERE id = $1", [w.runId]), 'cancelled'],
  ]) {
    const w = await asked(t);
    await toolAt(w, LINEAR);
    const done = callOf(w, undefined, 'save_issue');
    const row = await w.waitFor();
    await w.deliver();
    assert.equal(await editing(w, row.id, { a: 'Other' }), true);
    const card = await w.deliver();
    await end(w, card);
    await done;
    assert.equal(sent(w).length, 0);
    assert.equal((await w.db.query('SELECT status FROM tool_approvals WHERE id = $1', [card.id])).rows[0].status, said);
  }
});

test('an edit can only change words: the database itself refuses who and what a call is about, and calls it doesn\'t know', async (t) => {
  const w = await asked(t);
  const args = { title: 'A', to: 'Kim', body: 'B', more: { description: 'C' } };
  const who = { userId: w.sam.id, surface: 'slack', workspaceId: 'T1', actor: 'USAM' };
  const to = (path, value, of = args) => { const next = structuredClone(of); path.slice(0, -1).reduce((x, p) => x[p], next)[path.at(-1)] = value; return { args: next, changes: [{ path, value }] }; };
  for (const [name, path, host = LINEAR, at] of [['save_issue', ['to']], ['save_issue', ['body']], ['save_issue', ['more', 'description']], ['save_comment', ['title']], ['get_issue', ['title']], ['Save_issue', ['title']], ['run\nsave_issue', ['title']],
    ['save_issue', ['title'], 'keyed.docs.dev'], ['save_issue', ['title'], 'mcp.linear.app.evil.dev'], ['save_issue', ['title'], 'mcp.sentry.dev'], ['save_issue', ['title'], LINEAR, '/other'], ['create_issue', ['title']]]) {
    await toolAt(w, host, at);
    const done = callOf(w, args, name);
    const row = await w.waitFor();
    await w.deliver();
    for (const role of ['gateway', 'web']) assert.equal(await changeCall(asService(w.db, role), { ...who, id: row.id }, to(path, 'Ann')), false, `${host} ${name} ${path}`);
    assert.deepEqual((await w.pending()).map((r) => [r.id, r.args_json]), [[row.id, row.args_json]]);
    await w.approvals.cancel(row.id);
    await done;
  }
});

test('an edit that fits no card under a bot\'s long name is refused, and the old request still waits; one that is accepted always has a card', async (t) => {
  const w = await asked(t);
  await w.db.query("UPDATE bots SET name = $2 WHERE id = $1", [w.sam.bots.scout, 'b'.repeat(40)]);
  await toolAt(w, 'mcp.intercom.com');
  const done = callOf(w, { title: 'x'.repeat(500), description: 'x'.repeat(500), body: 'Short' }, 'create_article');
  const row = await w.waitFor();
  await w.deliver();
  const call = await openCall(w.db, { userId: w.sam.id, id: row.id, surface: 'slack', workspaceId: 'T1', actor: 'USAM', message: msg });
  let last = 600;
  while (last && changesOf(call, { c: 'y'.repeat(last) }).errors) last -= 1;
  assert.ok(last > 5 && last < 600, `the longest that is accepted: ${last}`);
  assert.match((await editing(w, row.id, { c: 'y'.repeat(last + 1) })).c, /can't show/);
  assert.deepEqual((await w.pending()).map((r) => r.id), [row.id]);
  assert.equal(await editing(w, row.id, { c: 'y'.repeat(last) }), true);
  const card = await w.deliver();
  assert.ok(card.text.includes('b'.repeat(40)) && card.text.includes('y'.repeat(last)));
  await w.approvals.cancel(card.id);
  await done;
});

/** What "Don't ask again" does: opens what it would cover, and says yes to that. */
async function standing(w, id, forDays = '30', { message = msg, ...place } = { surface: 'slack', workspaceId: 'T1', actor: 'USAM' }) {
  const who = { userId: w.sam.id, id, ...place };
  const asks = await openStanding(w.db, { ...who, message });
  return asks && { ...asks, made: await standFor(w.db, who, { covers: asks.covers, forDays }) };
}
const ruleRows = async (w) => (await w.db.query('SELECT * FROM standing_approvals ORDER BY created_at')).rows;

test('after "don\'t ask again" the same kind of call goes without a card, with other text in it; anything else still asks, and what went is said', async (t) => {
  const w = await asked(t);
  await toolAt(w, LINEAR);
  await answersIn(w, DM);
  const call = (more) => callOf(w, { title: 'Fix it', team: 'T', ...more }, 'save_issue');
  const first = call();
  const row = await w.waitFor();
  const card = await w.deliver();
  assert.deepEqual(card.buttons.map((b) => b.action), ['ok', 'edit', 'always', 'no'].map((x) => `tool:${x}:${row.id}`));
  const asks = await standing(w, row.id);
  assert.deepEqual([asks.covers, asks.made], ['words', 'made']);
  assert.match(asks.says.join(' '), /any text in title\. Everything else has to be the same\. At most 20 times a day/);
  assert.match(JSON.stringify(await first), /200/);
  assert.equal(sent(w).length, 1, 'the one that waited is sent');
  assert.equal(await w.approvals.withoutAsking(w.runId), '', 'that one was asked about');

  await call({ title: 'Another' });
  assert.equal(sent(w).length, 2);
  assert.equal(sent(w)[1].m.params.arguments.title, 'Another');
  await call({ title: 'A third' });
  assert.equal(await w.approvals.takeCard(), null, 'no card for either');
  assert.match(await w.approvals.withoutAsking(w.runId), /^Sent without asking you: save.?_issue on .*, 2 times\. You can stop that/);

  const other = call({ team: 'U' });
  await w.approvals.cancel((await w.waitFor()).id);
  await other;
  assert.equal(sent(w).length, 3, 'another team is asked about');

  await answersIn(w, { surface: 'slack', channelId: 'C1', externalUserId: 'USAM' });
  const open = call();
  const there = await w.waitFor();
  assert.ok(!(await w.deliver()).buttons.some((b) => b.action.startsWith('tool:always:')), 'others can read the answer: it asks, and no rule can come of it');
  assert.equal(await standing(w, there.id).then((r) => r.made), null);
  await w.approvals.cancel(there.id);
  await open;

  await answersIn(w, DM);
  await w.db.query('DELETE FROM standing_approvals');
  const stopped = call();
  await w.approvals.cancel((await w.waitFor()).id);
  await stopped;
  assert.equal(sent(w).length, 3, 'stopped: it asks again');
});

test('a rule that is stopped while a call is on its way stops that call; one that can\'t be shown whole goes by no rule', async (t) => {
  const w = await asked(t);
  await toolAt(w, LINEAR);
  await answersIn(w, DM);
  const done = callOf(w, { title: 'a' }, 'save_issue');
  await standing(w, (await w.waitFor(), await w.deliver()).id);
  await done;
  const { request, consume } = w.approvals;
  w.approvals.consume = async (id) => { await w.db.query('DELETE FROM standing_approvals'); return consume.call(w.approvals, id); };
  await callOf(w, { title: 'b' }, 'save_issue');
  assert.equal(sent(w).length, 1);
  w.approvals.consume = consume;
  assert.equal(typeof request, 'function');
  const again = callOf(w, { title: 'c' }, 'save_issue');
  await standing(w, (await w.waitFor(), await w.deliver()).id);
  await again;
  const [{ used_total: before }] = await ruleRows(w);
  await callOf(w, { title: 'x'.repeat(20_000) }, 'save_issue');
  assert.equal(sent(w).length, 2);
  assert.equal((await ruleRows(w))[0].used_total, before);
});

test('a call counted on one day is not sent on the next, so no day has more than its share; of many at once only so many go; old rules are swept', async (t) => {
  const w = await asked(t);
  await clearOfMidnight(w.db); // before the first use is counted
  await toolAt(w, LINEAR);
  await answersIn(w, DM);
  const call = (title) => callOf(w, { title }, 'save_issue');
  const first = call('a');
  await standing(w, (await w.waitFor(), await w.deliver()).id);
  await first;
  const { consume, dispatch } = w.approvals;
  const yesterday = (id) => w.db.query("UPDATE tool_approvals SET created_at = created_at - interval '1 day' WHERE id = $1", [id]);
  w.approvals.consume = async (id) => { await yesterday(id); return consume.call(w.approvals, id); };
  await call('before midnight');
  w.approvals.consume = consume;
  w.approvals.dispatch = async (id) => { await yesterday(id); return dispatch.call(w.approvals, id); };
  await call('midnight at the last look');
  w.approvals.dispatch = dispatch;
  // While the last look itself waits: every condition held when it was read, and one no longer does when it is done.
  const during = async (what, does, undo) => {
    const before = await ruleRows(w);
    await w.db.exec(`CREATE FUNCTION meanwhile() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN ${does}; RETURN NEW; END $$;
      CREATE TRIGGER meanwhile BEFORE UPDATE OF dispatched_at ON tool_approvals FOR EACH ROW EXECUTE FUNCTION meanwhile()`);
    await call(what);
    await w.db.exec('DROP TRIGGER meanwhile ON tool_approvals; DROP FUNCTION meanwhile()');
    assert.equal(sent(w).length, 1, what);
    assert.equal((await w.db.query("SELECT 1 FROM tool_approvals WHERE rule_id IS NOT NULL AND dispatched_at IS NOT NULL AND outcome IS DISTINCT FROM 'not_sent'")).rows.length, 0, `${what}: put down as not sent`);
    if (undo) await w.db.query(undo);
    await w.db.query('DELETE FROM standing_approvals');
    await w.db.query('INSERT INTO standing_approvals SELECT * FROM jsonb_populate_record(NULL::standing_approvals, $1)', [JSON.stringify({ ...before[0], used_today: 3 })]);
  };
  await during('midnight', "NEW.created_at := OLD.created_at - interval '1 day'");
  await during('its two minutes', "NEW.expires_at := now() - interval '1 second'");
  await during('stopped', 'DELETE FROM standing_approvals');
  await during('its days', "UPDATE standing_approvals SET expires_at = now() - interval '1 second'");
  await w.db.exec('ALTER TABLE connections DISABLE TRIGGER connections_gen'); // each on its own
  await during('grant taken back', "UPDATE relay_grants SET revoked_at = 'infinity' WHERE revoked_at IS NULL", "UPDATE relay_grants SET revoked_at = NULL WHERE revoked_at = 'infinity'");
  await during('another worker has the run', 'UPDATE runs SET claim_id = gen_random_uuid()', 'UPDATE runs r SET claim_id = g.claim_id FROM relay_grants g WHERE g.run_id = r.id');
  await during('the lease ran out', "UPDATE runs SET lease_until = now() - interval '1 second'", "UPDATE runs SET lease_until = now() + interval '1 hour'");
  await during('tool taken off', 'UPDATE connections SET taken_off_at = now()', 'UPDATE connections SET taken_off_at = NULL');
  await during('signed in to again', 'UPDATE connections SET conn_gen = conn_gen + 1', 'UPDATE connections SET conn_gen = conn_gen - 1');
  await during('account going', 'UPDATE users SET deleting_at = now()', 'UPDATE users SET deleting_at = NULL');
  await w.db.exec('ALTER TABLE connections ENABLE TRIGGER connections_gen');
  assert.equal(sent(w).length, 1, 'none of them went');
  assert.equal(await w.approvals.withoutAsking(w.runId), '', 'and none is said to have gone');
  await call('today');
  assert.equal(sent(w).length, 2, 'the rule itself still stands');

  const [rule] = await ruleRows(w);
  assert.equal(rule.used_today, 4); // three before, and today's
  await w.db.query('UPDATE standing_approvals SET used_today = 18');
  const rest = Promise.all(['b', 'c', 'd'].map(call));
  await w.approvals.cancel((await w.waitFor()).id);
  await rest;
  assert.equal(sent(w).length, 4, 'two were left for today, the third asks');
  await w.db.query("UPDATE standing_approvals SET used_on = used_on - 1");
  await call('a new day');
  assert.deepEqual([sent(w).length, (await ruleRows(w))[0].used_today], [5, 1]);

  await w.approvals.sweep();
  assert.equal((await ruleRows(w)).length, 1);
  await w.db.query("UPDATE standing_approvals SET expires_at = now() - interval '1 second'");
  await w.approvals.sweep();
  assert.deepEqual(await ruleRows(w), []);
});

test('what a rule covers: every call archie holds to reading and no other; the text that Edit knows; or only the same call', () => {
  assert.deepEqual(ASKS_EACH_TIME.filter((host) => Object.hasOwn(READING, host)), []);
  for (const [host, calls] of Object.entries(READING)) assert.deepEqual(calls, [...limitOf(host).calls], host);
  const at = (host, tool, args) => covered({ host, url: `https://${host}/mcp`, tool, args });
  assert.deepEqual(at('mcp.notion.com', 'notion-search', { query: 'x' }), { covers: 'reading', free: [] });
  assert.deepEqual(at(LINEAR, 'save_issue', { title: 'x', description: 5 }), { covers: 'words', free: ['title'] });
  assert.deepEqual(at('x.example', 'save_issue', { title: 'x' }), { covers: 'same', free: [] });
  for (const odd of ['constructor', '__proto__']) assert.equal(at(odd, 'toString', {}).covers, 'same');
  assert.equal(STANDING.days[0], 30);
  const look = standingLook({ covers: 'words', free: ['title'], tool: 'save_issue', name: 'Linear', args: { title: null, team: 'T', n: 1, to: ['Kim'] } });
  assert.match(look.says, /with any text in title/);
  const same = JSON.stringify(look.same);
  assert.ok(['team', 'T', 'Kim'].every((x) => same.includes(x)) && !same.includes('title'), same);
});

test('an edit that had to wait until the time was up changes nothing', { skip: !process.env.TEST_DATABASE_URL && 'needs two connections', timeout: 20_000 }, async (t) => {
  const w = await asked(t);
  await toolAt(w, LINEAR);
  const done = callOf(w, undefined, 'save_issue');
  const row = await w.waitFor();
  await w.deliver();
  const who = { userId: w.sam.id, id: row.id, surface: 'slack', workspaceId: 'T1', actor: 'USAM' };
  let edit;
  await w.db.transaction(async (tx) => {
    await tx.query("SELECT pg_advisory_xact_lock(hashtextextended('tool_approvals:' || $1::text, 0))", [w.sam.id]);
    await w.db.query("UPDATE tool_approvals SET expires_at = now() + interval '1 second' WHERE id = $1", [row.id]);
    edit = changeCall(w.db, who, { args: { title: 'B', n: 1e21 }, changes: [{ path: ['title'], value: 'B' }] });
    await new Promise((r) => { setTimeout(r, 1500); });
  });
  assert.equal(await edit, false);
  await done;
  assert.equal(sent(w).length, 0);
  assert.equal((await w.db.query('SELECT 1 FROM tool_approvals')).rows.length, 1);
});

test('Stop and the last look on two connections: stopped first, nothing goes; looked at first, it goes and Stop comes after', { skip: !process.env.TEST_DATABASE_URL && 'needs two connections', timeout: 20_000 }, async (t) => {
  const w = await asked(t);
  await toolAt(w, LINEAR);
  await answersIn(w, DM);
  const call = (title) => callOf(w, { title }, 'save_issue');
  const rule = async () => {
    const done = call('asked');
    await standing(w, (await w.waitFor(), await w.deliver()).id);
    await done;
  };
  const pause = () => new Promise((r) => { setTimeout(r, 400); });
  const settled = async (p) => { let over = false; p.then(() => { over = true; }, () => { over = true; }); await pause(); return over; };
  await rule();
  assert.equal(sent(w).length, 1);
  const { dispatch } = w.approvals;
  const waits = [];
  /** The last look, held up by what somebody else does to the rule on another connection. */
  const heldBy = (sql) => {
    w.approvals.dispatch = async (id) => {
      let look;
      await w.db.transaction(async (tx) => { await tx.query(sql); look = dispatch.call(w.approvals, id); waits.push(!await settled(look)); });
      return look;
    };
  };
  heldBy('DELETE FROM standing_approvals');
  await call('stopped while it waits');
  assert.deepEqual([sent(w).length, waits], [1, [true]], 'Stop was first: not sent');

  w.approvals.dispatch = dispatch;
  await rule();
  assert.equal(sent(w).length, 2);
  heldBy("UPDATE standing_approvals SET expires_at = clock_timestamp() + interval '200 milliseconds'");
  await call('over while it waits');
  assert.deepEqual([sent(w).length, waits], [2, [true, true]], 'its days ended during the wait: not sent');

  // The rule stays, and what the call needs goes, by a third connection, while the look waits for the rule.
  const { rows: [{ claim_id: claim }] } = await w.db.query('SELECT claim_id FROM runs WHERE id = $1', [w.runId]);
  for (const [what, sql, undo] of [['the run was lost', 'UPDATE runs SET claim_id = gen_random_uuid() WHERE id = $1', 'UPDATE runs SET claim_id = $2 WHERE id = $1'],
    ['the grant was taken back', "UPDATE relay_grants SET revoked_at = 'infinity' WHERE run_id = $1 AND revoked_at IS NULL", "UPDATE relay_grants SET revoked_at = NULL WHERE run_id = $1 AND revoked_at = 'infinity'"]]) {
    w.approvals.dispatch = dispatch;
    await w.db.query('DELETE FROM standing_approvals');
    await rule();
    const before = sent(w).length;
    w.approvals.dispatch = async (id) => {
      let look;
      await w.db.transaction(async (tx) => {
        await tx.query('SELECT 1 FROM standing_approvals FOR UPDATE');
        look = dispatch.call(w.approvals, id);
        assert.equal(await settled(look), false, `${what}: it waits for the rule`);
        await w.db.transaction((third) => third.query(sql, [w.runId])); // w.db's own connection is the one that waits
      });
      return look;
    };
    await call(what);
    assert.equal(sent(w).length, before, `${what}: not sent`);
    await w.db.query(undo, undo.includes('$2') ? [w.runId, claim] : [w.runId]);
  }

  w.approvals.dispatch = dispatch;
  await w.db.query('DELETE FROM standing_approvals');
  await rule();
  const soFar = sent(w).length;
  let stop;
  w.approvals.dispatch = (id) => w.db.transaction(async (tx) => {
    const goes = await createApprovals({ db: tx }).dispatch(id);
    stop = w.db.query('DELETE FROM standing_approvals');
    assert.equal(await settled(stop), false, 'Stop waits for the look that was first');
    return goes;
  });
  await call('looked at first');
  await stop;
  assert.deepEqual([sent(w).length, await ruleRows(w)], [soFar + 1, []]);
});

test('what can be changed in a call: words, in the calls of the tools we have looked up, by their exact names', () => {
  const of = (args, tool = 'save_issue', host = LINEAR, at = '/mcp') => textsIn(`https://${host}${at}`, tool, args).map((f) => [f.label, f.value]);
  assert.deepEqual(of({ id: 'ABC-1', team: 'Core', body: 'a', text: 'b', summary: 'c', filter: { title: 'd' }, title: 'Hi', description: 'one\r\ntwo' }), [['title', 'Hi'], ['description', 'one\ntwo']]);
  for (const title of ['', ' ', null, 1, ['x'], { text: 'x' }, 'a\u200bb', 'a\u0007', '\ud800x']) assert.deepEqual(of({ title, description: 'B' }), [['description', 'B']], JSON.stringify(title));
  const all = { title: 'A', description: 'B', body: 'C', content: 'D', text: 'E', message: 'F', name: 'G' };
  assert.deepEqual(of(all, 'save_comment'), [['body', 'C']]);
  assert.deepEqual(of(all, 'update_note', 'mcp.mem.ai'), [['content', 'D']]);
  for (const [tool, host, at] of [['get_issue', LINEAR], ['delete_issue', LINEAR], ['SAVE_ISSUE', LINEAR], ['save_issue2', LINEAR], ['toString', LINEAR], ['constructor', LINEAR], ['create_note', LINEAR], ['create_issue', LINEAR], ['update_issue', LINEAR], ['create_comment', LINEAR], ['save_issue', LINEAR, '/'], ['save_issue', LINEAR, '/other'], ['save_issue', `${LINEAR}:8443`],
    ['save_issue', 'keyed.docs.dev'], ['save_issue', 'x.mcp.linear.app'], ['save_issue', 'constructor'], ['save_issue', null], ['save_issue', 'mcp.sentry.dev']]) assert.deepEqual(of(all, tool, host, at), [], `${host}${at ?? ''} ${tool}`);
  assert.deepEqual(of({}), []);
});

test('what was typed: tidied, refused when the card could not show it, and the rest of the call stays to the letter', () => {
  const args = { title: ' Old ', body: 'a\r\nb', n: 2 };
  const connection = { name: 'x', host: 'mcp.intercom.com', url: 'https://mcp.intercom.com/mcp' };
  const textsOf = (of) => textsIn(connection.url, 'create_article', of);
  const call = { tool: 'create_article', args, connection, guest: false, fields: textsOf(args) };
  assert.deepEqual(changesOf(call, { a: 'Old', b: 'a\r\nb ', c: 'no such field' }), { changes: [], args }, 'untouched: also the space and the line end a text box takes away');
  assert.deepEqual(changesOf(call, { a: 'N\0ew \ud800' }).args, { ...args, title: 'New \ufffd' });
  assert.deepEqual(args.title, ' Old ', 'the call itself is left alone');
  assert.deepEqual(changesOf(call, {}), { changes: [], args });
  assert.deepEqual(changesOf(call, null), { changes: [], args });
  assert.match(changesOf(call, { a: '  ' }).errors.a, /empty/);
  assert.match(changesOf(call, { a: 'x'.repeat(601) }).errors.a, /600/);
  const big = { title: 'x'.repeat(500), description: 'x'.repeat(500), body: 'short' };
  assert.match(changesOf({ ...call, args: big, fields: textsOf(big) }, { c: 'y'.repeat(400) }).errors.c, /can't show/, 'too much for one card');
  // Whatever the bot is called and wherever the tool is: what is accepted has a card, up to the last letter.
  const far = { ...call, connection: { ...connection, url: `https://x.example/${'p'.repeat(500)}` } };
  const wide = { title: 'x'.repeat(500), description: 'x'.repeat(300), body: 'short' };
  const taken = (n) => !changesOf({ ...far, args: wide, fields: textsOf(wide) }, { c: 'y'.repeat(n) }).errors;
  const shown = (n) => cardText({ ...far, args: { ...wide, body: 'y'.repeat(n) }, bot: 'b'.repeat(40) }) !== null;
  const sizes = Array.from({ length: 600 }, (_, i) => i + 1);
  assert.deepEqual(sizes.filter(taken), sizes.filter(shown));
  assert.ok(shown(1) && !shown(600));
  const turned = changesOf(call, { b: 'a\u202eb' }).args;
  assert.match(cardText({ ...call, args: turned }), /a\\u202eb/, 'what a card can only show as an escape is shown as one');
});

test('the Exa preset shows its complete endpoint for approval before calling the tool', async (t) => {
  const w = await asked(t);
  const exa = PRESETS.find((p) => p.name === 'exa');
  // The keyed fixture supplies a stand-in credential. Use the actual preset endpoint for the stored grant and card.
  await w.db.query(`UPDATE connections SET provider = 'mcp:' || $2, name = $2, url = $3, host = $4 WHERE id = $1`,
    [w.conn, exa.name, exa.url, new URL(exa.url).hostname]);
  w.token = await w.mint();

  const done = callOf(w);
  const row = await Promise.race([
    w.waitFor(),
    done.then((response) => assert.fail(`call completed before approval: ${JSON.stringify(response.json)}`)),
  ]);
  assert.deepEqual(row.shown, { name: 'exa', host: 'mcp.exa.ai', url: exa.url });
  assert.equal(sent(w).length, 0);
  const card = await w.deliver();
  assert.ok(card.text.includes(exa.url));
  assert.equal(await w.approvals.decide({ userId: w.sam.id, id: row.id, yes: true, message: msg, surface: 'slack', workspaceId: 'T1', actor: 'USAM' }), 'approved');
  assert.equal((await done).status, 200);
  assert.deepEqual(sent(w).map((c) => c.url), [exa.url]);
});

test('a tool in trouble is named, with where to fix it, only in a run whose answer its owner alone reads', async (t) => {
  const w = await setup(t);
  const said = async (replyTo) => {
    await w.db.query('UPDATE runs SET reply_to = $2 WHERE id = $1', [w.runId, replyTo && JSON.stringify(replyTo)]);
    const { code, message } = (await w.say(w.token, rpc('tools/list', {}))).json.error;
    if (/isn't working/.test(message)) assert.equal(code, -32003, 'the code is the same for every reason too');
    return message;
  };
  for (const [status, re] of [[401, /^keyed refused archie.*Tools/], [403, /^keyed refused/], [500, /^keyed failed/]]) {
    w.server.status = status;
    assert.match(await said(DM), re);
    assert.match(await said({ surface: 'slack', externalUserId: 'U1' }), re, 'just a person: a direct message');
    for (const to of [null, { surface: 'slack', channelId: 'C1' }, { surface: 'slack', channelId: 'C1', externalUserId: 'U1' }, { surface: 'slack', channelId: 'C1', private: false }, { surface: 'slack', channelId: 'C1', private: 'true' }]) {
      assert.doesNotMatch(await said(to), /keyed|refused|failed|sign|web page/i, JSON.stringify(to));
    }
  }
  w.server.status = null;
  w.sealed.clear();
  assert.match(await said(DM), /^keyed can't be used until the user connects it again.*Tools/);
  assert.doesNotMatch(await said({ surface: 'slack', channelId: 'C1' }), /keyed|connect/i);
});

test('what goes wrong with an approved call is told in full to the owner alone; what the tool found, wherever it was asked', async (t) => {
  const w = await setup(t);
  const approve = async (c) => ({ ok: true, tool: c.tool, args: c.args });
  let answer;
  const post = async (url, o) => (JSON.parse(o.body ?? '{}').method === 'tools/call' ? answer(JSON.parse(o.body).id) : w.server.post(url, o));
  const relayOf = (names) => createRelay({ grants: w.grants, key: (row) => w.c.key(row), post, approve, names });
  const ok = (message) => (id) => ({ status: 200, headers: {}, messages: [JSON.stringify({ jsonrpc: '2.0', id, ...message })] });
  const found = { content: [{ type: 'text', text: 'keyed says hello' }] };
  const bad = [
    [ok({ error: { code: -31999, message: 'keyed: workspace suspended' } }), /-31999.*keyed: workspace suspended/],
    [ok({ result: { isError: true, content: [{ type: 'text', text: 'keyed: token expired' }], structuredContent: { why: 'keyed' } } }), /keyed: token expired/],
    [() => ({ status: 401, headers: {}, messages: [''] }), /keyed refused archie.*Tools.*not known whether the tool took the call\. Do not send it again/],
  ];
  for (const [to, names, alone] of [['{"surface":"slack","channelId":"D1","private":true}', true, true], ['{"surface":"slack","channelId":"D1","private":true}', false, false], ['{"surface":"slack","channelId":"C1"}', true, false]]) {
    await w.db.query('UPDATE runs SET reply_to = $2 WHERE id = $1', [w.runId, to]);
    const relay = relayOf(names);
    t.after(() => relay.stop());
    const ask = async (message) => JSON.stringify((await relay.handle({ token: w.token, body: JSON.stringify(message) })).json);
    assert.match(await ask(rpc('tools/list', {})), /read_note/, 'it worked until then');
    for (const [a, re] of bad) {
      answer = a;
      const said = await ask(rpc('tools/call', { name: 'read_note', arguments: {} }));
      if (alone) assert.match(said, re);
      else assert.doesNotMatch(said, /keyed|31999|suspended|expired|refused|web page/);
    }
    assert.match(await ask(rpc('tools/call', { name: 'read_note', arguments: {} })), /not known whether the tool took the call\. Do not send it again/);
    answer = ok({ result: found });
    assert.match(await ask(rpc('tools/call', { name: 'read_note', arguments: {} })), /keyed says hello/);
  }
});

test('declined, unanswered, or ended by the run: nothing is sent', async (t) => {
  const w = await asked(t, { waitMs: 150 });
  let d = callOf(w);
  let row = await w.waitFor(); await w.deliver();
  await w.approvals.decide({ userId: w.sam.id, id: row.id, yes: false, message: msg, surface: 'slack', workspaceId: 'T1', actor: 'USAM' });
  assert.equal((await d).json.result.isError, true);
  d = callOf(w);
  await w.waitFor();
  assert.match((await d).json.result.content[0].text, /did not answer/);
  d = callOf(w, { a: 1 });
  row = await w.waitFor(); await w.deliver();
  await w.db.query("UPDATE runs SET status = 'succeeded', finished_at = now() WHERE id = $1", [w.runId]);
  assert.equal((await d).status, 401);
  assert.equal(await w.approvals.decide({ userId: w.sam.id, id: row.id, yes: true, message: msg, surface: 'slack', workspaceId: 'T1', actor: 'USAM' }), 'over');
  assert.equal(sent(w).length, 0);
});

test('an answer that comes after the tool was changed sends nothing', async (t) => {
  const w = await asked(t);
  const d = callOf(w);
  const row = await w.waitFor(); await w.deliver();
  await w.c.add(w.sam.id, { ...KEYED, key: 'newer-key' }, back);
  assert.equal((await d).status, 401);
  assert.equal(sent(w).length, 0);
  assert.equal(await w.approvals.decide({ userId: w.sam.id, id: row.id, yes: true, message: msg, surface: 'slack', workspaceId: 'T1', actor: 'USAM' }), 'over');
});

test('what can\'t be shown whole is not asked; secrets are hidden; too many waiting are refused; a restart ends them', async (t) => {
  const w = await asked(t);
  assert.match((await callOf(w, { text: 'x'.repeat(5000) })).json.result.content[0].text, /too long/);
  assert.equal((await w.pending()).length, 0);
  const text = cardText({ tool: 'w', args: { note: 'a`b <@U1> \u202e' }, connection: { name: 'n', host: 'h' } });
  assert.ok(text.match(/`/g).length === 8 && !text.includes('<@') && !text.includes('\u202e'));
  for (const key of ['api_key', 'password', 'Authorization', 'token']) assert.equal(cardText({ tool: 'w', args: { [key]: 'hunter2' }, connection: { name: 'n', host: 'h' } }), null, `${key}: not asked`);
  assert.match((await callOf(w, { api_key: 'x' })).json.result.content[0].text, /sensitive/);
  const ids = [];
  let n = 0;
  const other = async () => { // another bot of the same person, with its own run: one running run per bot
    const bot = (await w.db.query('INSERT INTO bots (user_id, name) VALUES ($1, $2) RETURNING id', [w.sam.id, `extra${++n}`])).rows[0].id;
    await w.c.allow(w.sam.id, 'keyed', `extra${n}`, true);
    const run = (await w.db.query("INSERT INTO runs (user_id, bot_id, trigger_kind, status, claim_id, lease_until) VALUES ($1, $2, 'message', 'running', gen_random_uuid(), now() + interval '1 hour') RETURNING id", [w.sam.id, bot])).rows[0].id;
    return w.say(await w.mint({ runId: run, botId: bot }), rpc('tools/call', { name: 'write_note', arguments: { run } }, 7));
  };
  callOf(w, { i: 0 }).catch(() => {}); await new Promise((x) => setTimeout(x, 60));
  assert.match((await callOf(w, { i: 1 })).json.result.content[0].text, /already has one waiting/, 'one waiting call per run');
  for (let i = 0; i < 4; i++) { other().catch(() => {}); for (let k = 0; k < 100 && (await w.pending()).length < i + 2; k++) await new Promise((x) => setTimeout(x, 30)); }
  assert.equal((await w.pending()).length, 5);
  assert.match((await other()).json.result.content[0].text, /Too many/);
  await w.approvals.endAll();
  assert.equal((await w.pending()).length, 0);
  assert.equal(ids.length, 0);
});

test('numbers that a double would change are refused; the ones that are exact pass through unchanged', () => {
  for (const bad of ['9007199254740993', '1e400', '1e-400', '0.1234567890123456789', '12345678901234567890e5', '1.00000000000000001', '4e-324', '-0', '-0.0', '1.7976931348623159e308']) assert.throws(() => strictJson(`{"n":${bad}}`), undefined, bad);
  for (const ok of ['0', '-0.5', '1e21', '1.5e-7', '9007199254740991', '123456789012345e3', '0.000']) assert.doesNotThrow(() => strictJson(`{"n":${ok}}`), ok);
});

test('a call whose answer never came back is unknown, and is not sent again', async (t) => {
  const w = await asked(t);
  const real = w.server.post;
  w.server.post = async (url, o) => { if (JSON.parse(o.body).method === 'tools/call') throw new Error('socket closed'); return real(url, o); };
  const d = callOf(w);
  const row = await w.waitFor(); await w.deliver();
  await w.approvals.decide({ userId: w.sam.id, id: row.id, yes: true, message: msg, surface: 'slack', workspaceId: 'T1', actor: 'USAM' });
  await d;
  assert.equal((await w.db.query('SELECT outcome FROM tool_approvals WHERE id = $1', [row.id])).rows[0].outcome, 'unknown');
  assert.equal(await w.approvals.consume(row.id), null);
  await w.db.query("UPDATE tool_approvals SET outcome = NULL WHERE id = $1", [row.id]);
  await w.approvals.endAll();
  assert.equal((await w.db.query('SELECT outcome FROM tool_approvals WHERE id = $1', [row.id])).rows[0].outcome, 'unknown', 'a restart with no receipt');
});

test('what the card shows is unambiguous, whole, and within the platform limit; odd characters are written out, not dropped', () => {
  const a = cardText({ tool: 't', args: { x: 'a‮b' }, connection: { name: 'n', host: 'h' } });
  const b = cardText({ tool: 't', args: { x: 'ab' }, connection: { name: 'n', host: 'h' } });
  assert.notEqual(a, b);
  assert.match(a, /\\u202e/);
  assert.notEqual(cardText({ tool: 't', args: { x: 'a\u0001b' }, connection: { name: 'n', host: 'h' } }), cardText({ tool: 't', args: { x: 'ab' }, connection: { name: 'n', host: 'h' } }));
  assert.match(cardText({ tool: 't', args: { x: '@everyone `x` <b>' }, connection: { name: 'n', host: 'h' } }), /\\u0040everyone \\u0060x\\u0060 \\u003cb\\u003e/);
  assert.equal(cardText({ tool: 't', args: { x: '\u{E0041}' }, connection: { name: 'n', host: 'h' } }), null, 'a character that cannot be written out is refused');
  assert.match(cardText({ tool: 't', args: { x: '||[a](https://b.c)|| ``` *d*' }, connection: { name: 'n', host: 'h' } }), /It will send:\n```\n[^`]*\|\|\[a\]\\u0028https:\/\/b\.c\)\|\| \\u0060\\u0060\\u0060 \*d\*[^`]*\n```\n/);
  const big = cardText({ tool: 't', args: { a: 'x'.repeat(590), b: 'y'.repeat(590), c: 'z'.repeat(590) }, connection: { name: 'n', host: 'h' } });
  assert.equal(big, null, 'too long to show whole, with the buttons, in one message');
});

test('the last check before sending: past its deadline after use, or a gone client, is not sent and says so; a restart tells unused from unknown', async (t) => {
  const w = await asked(t);
  const done = callOf(w);
  const row = await w.waitFor();
  await w.deliver();
  await w.approvals.decide({ userId: w.sam.id, id: row.id, yes: true, message: msg, surface: 'slack', workspaceId: 'T1', actor: 'USAM' });
  // The approval's time runs out between its use and the send.
  const real = w.approvals.consume;
  w.approvals.consume = async (id) => { const used = await real(id); await w.db.query("UPDATE tool_approvals SET expires_at = now() - interval '1 second' WHERE id = $1", [id]); return used; };
  const r = await done;
  assert.equal(sent(w).length, 0, 'nothing went out after the deadline');
  assert.match(JSON.stringify(r.json), /not sent|Nothing was sent/);
  const [after] = (await w.db.query('SELECT status, outcome, args_json FROM tool_approvals WHERE id = $1', [row.id])).rows;
  assert.deepEqual([after.status, after.outcome, after.args_json], ['consumed', 'not_sent', ''], 'what was asked is dropped once it is over');
  assert.match(closedText(after), /was not sent/);
  // Used and marked as going out, no answer, then a restart: unknown, and the card says so.
  await w.db.query("UPDATE tool_approvals SET outcome = NULL, dispatched_at = now() WHERE id = $1", [row.id]);
  await w.approvals.endAll();
  const [unk] = (await w.db.query('SELECT status, outcome FROM tool_approvals WHERE id = $1', [row.id])).rows;
  assert.equal(unk.outcome, 'unknown');
  assert.match(closedText(unk), /can't tell whether it went through/);
});

test('a card is delivered only for a live request, and only the latest try may record its card', async (t) => {
  const w = await asked(t);
  const done = callOf(w);
  const row = await w.waitFor();
  const first = await w.approvals.takeCard();
  await w.db.query("UPDATE tool_approvals SET card_after = now() WHERE id = $1", [row.id]);
  const second = await w.approvals.takeCard();
  assert.equal(await w.approvals.cardSent(first.id, first.try, { surface: 'slack', workspaceId: 'T1', actor: 'USAM', app: 'A1', verif: first.to[0].verif }, { ...msg }), false, 'an older try records nothing');
  // The run ends while the second card is being sent: nothing is recorded, and no new card is taken.
  await w.db.query("UPDATE runs SET status = 'cancelled' WHERE id = $1", [w.runId]);
  assert.equal(await w.approvals.stillToSend(second, second.to[0]), false);
  await w.db.query("UPDATE tool_approvals SET card_after = now() WHERE id = $1", [row.id]);
  assert.equal(await w.approvals.takeCard(), null);
  await done;
});

test('the card in parts says all that its text says, and two different values never look the same there either', async (t) => {
  const connection = { name: 'Linear', host: 'h.test', url: 'https://h.test/mcp' };
  const look = (args, more = {}) => cardLook({ tool: 'create_issue', args, bot: 'scout', connection, ...more });
  assert.deepEqual(look({ title: 'Finish the slides', due: '2026-12-31', labels: ['a', 2], more: { deep: [true] } }), {
    title: 'Can scout use create_issue on Linear?',
    box: [{ name: 'title', value: 'Finish the slides' }, { name: 'due', value: '2026-12-31' }, { name: 'labels', value: 'list of 2:' }, { name: '1.', value: 'a', deep: 1 }, { name: '2.', value: '2', deep: 1 },
      { name: 'more', value: 'object:' }, { name: 'deep', value: 'list of 1:', deep: 1 }, { name: '1.', value: 'true', deep: 2 }],
    after: ['It goes to https://h.test/mcp', 'This is not sent unless you press Allow, and then only once, in the next 10 minutes.'],
  });
  assert.deepEqual(look({}).box, []);
  const values = [5, '5', '5 ', ' 5', '1e3', 1000, true, 'true', null, 'null', '', [], '[] (an empty list)', {}, '{} (an empty object)', ['x'], 'list of 1:', { x: 1 }, 'object:', '"5"', '\\u0040x', '@x', 'a\u202eb', 'ab', 'a\nb', 'a\\nb', 'a b', 'a\u00a0b'];
  const shown = values.map((x) => look({ x }).box[0].value);
  assert.equal(new Set(shown).size, values.length, JSON.stringify(shown));
  assert.ok(shown.every((s) => !/(?! )[\p{Cc}\p{Cf}\p{Zs}]/u.test(s)));
  for (const [hidden, seen] of [['\u00a0', '\\u00a0'], ['\u3000', '\\u3000'], ['\u3164', '\\u3164'], ['\u2800', '\\u2800'], ['\ufe0f', '\\ufe0f'], ['\u{e0100}', '\\u{e0100}']]) assert.equal(look({ x: `a${hidden}b` }).box[0].value, `"a${seen}b"`, 'what looks like a space or like nothing is written out');
  // Two spellings of the same letters: the one that isn't the usual says so, in a value and in a name.
  for (const [usual, other, seen] of [['caf\u00e9', 'cafe\u0301', 'cafe\\u0301'], ['\u00c5', '\u212b', '\\u212b'], ['\uac00', '\u1100\u1161', '\\u1100\\u1161'], ['a\u0323\u0302b', 'a\u0302\u0323b', 'a\\u0302\\u0323b'], ['\u4e0d', '\uf967', '\\uf967']]) {
    assert.deepEqual(look({ x: other, [other]: 1 }).box.flatMap((b) => [b.name, b.value]), ['x', `"${seen}"`, `"${seen}"`, '1']);
    assert.equal(look({ x: usual.normalize('NFC') }).box[0].value, usual.normalize('NFC'), 'and the usual one is as it is');
  }
  const odd = { ...connection, url: 'https://h.test/a&b/@c/mcp' };
  assert.equal(cardLook({ tool: 't', args: {}, connection: odd }).after[0], `It goes to ${odd.url}`, 'the address to the letter');
  assert.notEqual(look({ '1.': 'a' }).box[0].name, look(['a']).box[0].name);
  assert.equal(cardLook({ tool: 'a\u202eb', args: {}, connection }).title, 'Can one of your bots use "a\\u202eb" on Linear?');
  const others = look({}, { where: 'https://acme.slack.com/archives/C1/p1' });
  assert.match(others.before, /Somebody else asked .*C1\/p1$/);
  assert.match(others.after.join(' '), /tell everybody in that channel .* next 4 minutes/);

  const w = await asked(t);
  const call = callOf(w, { title: 'plan' });
  const row = await w.waitFor();
  const card = await w.deliver();
  assert.deepEqual(card.look.box, [{ name: 'title', value: 'plan' }], 'it goes along with the text');
  assert.ok(card.look.title.startsWith(`Can ${(await w.db.query('SELECT name FROM bots WHERE id = $1', [row.bot_id])).rows[0].name} use `), 'and says whose question it is');
  await w.approvals.decide({ userId: w.sam.id, id: row.id, yes: false, message: msg, surface: 'slack', workspaceId: 'T1', actor: 'USAM' });
  await call;
});

test('empty containers are not confused; the endpoint is shown whole; a client that leaves during setup gets nothing sent', async (t) => {
  const c = { name: 'n', host: 'h', url: 'https://h.test/mcp/v1' };
  const card = (args) => cardText({ tool: 't', args, connection: c });
  assert.notEqual(card({ a: {} }), card({ a: [] }));
  assert.match(card({ a: {} }), /\{\} \(an empty object\)/);
  assert.match(card({ a: [] }), /\[\] \(an empty list\)/);
  assert.match(card({ a: [{}, []] }), /\[0\] \{\} \(an empty object\)\n.*\[1\] \[\] \(an empty list\)/);
  assert.match(card({ a: 1 }), /h\.test\/mcp\/v1/);
  const w = await asked(t);
  for (const bad of ['https://u:p@h.test/x', 'https://h.test/x?token=1', 'http://h.test/x']) {
    assert.match((await w.approvals.request({ userId: w.sam.id, botId: w.botId, runId: w.runId, connectionId: w.connId ?? null, grantId: null, tool: 't', args: {}, connection: { name: 'n', host: 'h', url: bad } })).refused ?? '', /address/);
  }
  // The client leaves while the tool session is being set up: after the approval, before the call goes out.
  let gone = false;
  const post = w.server.post;
  const relay = createRelay({ grants: w.grants, key: (row) => w.c.key(row), approve: approveHook({ approvals: w.approvals }),
    post: async (u, o) => { const r = await post(u, o); if (JSON.parse(o.body).method === 'initialize') gone = true; return r; } });
  const done = relay.handle({ token: w.token, body: JSON.stringify(rpc('tools/call', { name: 'write_note', arguments: { a: 1 } }, 3)), gone: () => gone });
  const row = await w.waitFor();
  await w.deliver();
  await w.approvals.decide({ userId: w.sam.id, id: row.id, yes: true, message: msg, surface: 'slack', workspaceId: 'T1', actor: 'USAM' });
  const r = await done;
  assert.match(JSON.stringify(r.json), /Nothing was sent/);
  assert.equal(sent(w).length, 0);
  assert.equal((await w.db.query('SELECT outcome FROM tool_approvals WHERE id = $1', [row.id])).rows[0].outcome, 'not_sent');
});

test('a person with no direct message to archie is not asked, with words for the bot; the card goes only there; another actor or channel is refused; unlinking removes it', async (t) => {
  const w = await asked(t);
  await w.db.query('DELETE FROM owner_dms');
  const r = await callOf(w);
  assert.match(JSON.stringify(r.json), /direct message once/);
  assert.equal(sent(w).length, 0);
  assert.equal((await w.db.query('SELECT count(*)::int AS n FROM tool_approvals')).rows[0].n, 0, 'no approval, so no card');
  await w.dm();
  const done = callOf(w);
  const row = await w.waitFor();
  const card = await w.deliver();
  assert.deepEqual(card.to.map(({ verif: _verif, ...t }) => t), [{ surface: 'slack', workspaceId: 'T1', externalUserId: 'USAM', channelId: 'D1', app: 'A1' }]);
  const press = (o) => w.approvals.decide({ userId: w.sam.id, id: row.id, yes: true, message: msg, surface: 'slack', workspaceId: 'T1', actor: 'USAM', ...o });
  assert.equal(await press({ actor: 'UOTHER' }), null, 'same Archie person, another external account');
  assert.equal(await press({ message: { channelId: 'C9', messageId: 'M1' } }), null, 'a press from another channel');
  assert.equal(await press({}), 'approved');
  await done;
  await w.db.query("DELETE FROM identities WHERE external_user_id = 'USAM'");
  assert.equal((await w.db.query('SELECT count(*)::int AS n FROM owner_dms')).rows[0].n, 0, 'unlinked: the row goes with it');
});

test('the recipient is checked again at each step: unlink or a changed DM stops the card, the press and the use; an expired approval ends as expired', async (t) => {
  const w = await asked(t);
  const done = callOf(w);
  const row = await w.waitFor();
  const card = await w.approvals.takeCard();
  const to = card.to[0];
  const who = { surface: 'slack', workspaceId: 'T1', actor: 'USAM', app: 'A1', verif: to.verif };
  const verifNow = async () => (await w.db.query("SELECT verif FROM owner_dms WHERE user_id = $1", [w.sam.id])).rows[0].verif;
  assert.equal(await w.approvals.stillToSend(card, to), true);
  assert.equal(await w.approvals.stillToSend(card, { ...to, channelId: 'D2' }), false, 'not the recorded DM');
  assert.equal(await w.approvals.stillToSend(card, { ...to, externalUserId: 'UOTHER' }), false, 'not the recorded person');
  assert.equal(await w.approvals.stillToSend(card, { ...to, app: 'A2' }), false, 'not the same shared app');
  await w.approvals.forgetOtherApps('slack', 'A2');
  assert.equal(await w.approvals.stillToSend(card, to), false, 'the configured app changed: the DM is forgotten');
  await w.dm();
  await w.db.query('DELETE FROM owner_dms');
  assert.equal(await w.approvals.stillToSend(card, to), false, 'unlinked before a part is sent');
  assert.equal(await w.approvals.cardSent(card.id, card.try, who, msg), false, 'no card is recorded for a recipient that is gone');
  await w.dm();
  assert.equal(await w.approvals.cardSent(card.id, card.try, who, msg), false, 'a DM verified again is a new verification, not the one that was checked');
  assert.equal(await w.approvals.cardSent(card.id, card.try, { ...who, verif: await verifNow() }, msg), true);
  const press = { userId: w.sam.id, id: row.id, yes: true, message: msg, surface: 'slack', workspaceId: 'T1', actor: 'USAM' };
  await w.db.query('DELETE FROM owner_dms');
  assert.equal(await w.approvals.decide(press), 'over', 'a press after the DM is gone decides nothing');
  assert.equal((await w.db.query('SELECT status FROM tool_approvals WHERE id = $1', [row.id])).rows[0].status, 'pending');
  await w.dm();
  assert.equal(await w.approvals.decide(press), 'over', 'the same DM verified again is a new verification: the old card stays dead');
  await w.db.query("UPDATE tool_approvals SET card_dm = $2 WHERE id = $1", [row.id, await verifNow()]);
  assert.equal(await w.approvals.decide(press), 'approved');
  await w.db.query('DELETE FROM owner_dms');
  assert.equal(await w.approvals.consume(row.id), null, 'the stored arguments are not handed out once the recipient is gone');
  await w.db.query("UPDATE tool_approvals SET expires_at = now() - interval '1 second' WHERE id = $1", [row.id]);
  await w.approvals.expire();
  assert.equal((await w.db.query('SELECT status FROM tool_approvals WHERE id = $1', [row.id])).rows[0].status, 'expired');
  assert.match(closedText({ status: 'expired', outcome: null }), /Nothing was sent/);
  await done;
});

test('a card that is too long once the chat service has written it is never made', () => {
  const c = { name: 'n', host: 'h', url: 'https://h.test/mcp' };
  const arg = (x) => cardText({ tool: 't', args: { a: x }, connection: c });
  assert.notEqual(arg('x'.repeat(300)), null);
  assert.equal(arg('](' .repeat(500)), null, 'each link marker grows by one character when written');
});

test('a client that leaves while the dispatch marker is being written gets nothing sent', async (t) => {
  const w = await asked(t);
  let gone = false;
  const real = w.approvals.dispatch;
  const hooked = { ...w.approvals, dispatch: async (id) => { const r = await real(id); gone = true; return r; } };
  const relay = createRelay({ grants: w.grants, key: (row) => w.c.key(row), approve: approveHook({ approvals: hooked }), post: w.server.post });
  const done = relay.handle({ token: w.token, body: JSON.stringify(rpc('tools/call', { name: 'write_note', arguments: { a: 1 } }, 3)), gone: () => gone });
  const row = await w.waitFor();
  await w.deliver();
  await w.approvals.decide({ userId: w.sam.id, id: row.id, yes: true, message: msg, surface: 'slack', workspaceId: 'T1', actor: 'USAM' });
  const r = await done;
  assert.match(JSON.stringify(r.json), /Nothing was sent/);
  assert.equal(sent(w).length, 0);
  assert.equal((await w.db.query('SELECT outcome FROM tool_approvals WHERE id = $1', [row.id])).rows[0].outcome, 'not_sent');
});

test('the shared app changing ends an outstanding card for good: re-verifying the old DM does not bring it back', async (t) => {
  const w = await asked(t);
  const done = callOf(w);
  const row = await w.waitFor();
  await w.deliver();
  await w.approvals.forgetOtherApps('slack', 'A2');
  assert.equal((await w.db.query('SELECT status FROM tool_approvals WHERE id = $1', [row.id])).rows[0].status, 'cancelled', 'ended in the same operation');
  await w.dm(); // the original app's DM is verified again
  const press = { userId: w.sam.id, id: row.id, yes: true, message: msg, surface: 'slack', workspaceId: 'T1', actor: 'USAM' };
  assert.notEqual(await w.approvals.decide(press), 'approved');
  assert.equal((await w.db.query('SELECT status FROM tool_approvals WHERE id = $1', [row.id])).rows[0].status, 'cancelled');
  await done;
});

test('a grant belongs to the exact claim and lease of its run, and to one generation of the bot\'s access to the tool', async (t) => {
  const w = await setup(t);
  assert.ok(w.token);
  const live = async (token = w.token) => (await w.grants.check(token)) !== null;
  assert.equal(await w.mint({ claimId: '00000000-0000-4000-8000-000000000000' }), undefined, 'not made for a claim that is not the run\'s');
  await w.db.query("UPDATE runs SET lease_until = now() - interval '1 second' WHERE id = $1", [w.runId]);
  assert.equal(await live(), false, 'the lease ran out');
  assert.equal(await w.mint(), undefined, 'and none is made on a lapsed lease');
  await w.db.query("UPDATE runs SET lease_until = now() + interval '1 hour' WHERE id = $1", [w.runId]);
  assert.equal(await live(), true, 'the same claim, renewed');
  await w.db.query('UPDATE runs SET claim_id = gen_random_uuid() WHERE id = $1', [w.runId]);
  assert.equal(await live(), false, 'another worker took the run: the old grant is not good for it');
  const fresh = await w.mint();
  assert.ok(fresh);
  assert.equal(await live(fresh), true);
  assert.equal(await live(w.token), false, 'making one took the older away');
  await w.db.query('DELETE FROM bot_connections WHERE bot_id = $1 AND connection_id = $2', [w.sam.bots.scout, w.conn]);
  await w.db.query('INSERT INTO bot_connections (user_id, bot_id, connection_id) VALUES ($1, $2, $3)', [w.sam.id, w.sam.bots.scout, w.conn]);
  assert.equal(await live(fresh), false, 'access taken away and given back is a new generation: the old grant stays dead');
  const again = await w.mint();
  assert.ok(again);
  assert.equal(await live(again), true);
  const many = await Promise.all([w.mint(), w.mint(), w.mint()]);
  assert.equal((await w.db.query('SELECT count(*)::int AS n FROM relay_grants WHERE run_id = $1 AND revoked_at IS NULL', [w.runId])).rows[0].n, 1, 'one live grant per run and tool, however many were asked at once');
  assert.ok(many.filter(Boolean).length >= 1);
});

test('the caps on waiting calls hold when many ask at the same moment', async (t) => {
  const w = await asked(t);
  const runs = [];
  for (let i = 0; i < 8; i++) {
    const bot = (await w.db.query('INSERT INTO bots (user_id, name) VALUES ($1, $2) RETURNING id', [w.sam.id, `race${i}`])).rows[0].id;
    await w.c.allow(w.sam.id, 'keyed', `race${i}`, true);
    const run = (await w.db.query("INSERT INTO runs (user_id, bot_id, trigger_kind, status, claim_id, lease_until) VALUES ($1, $2, 'message', 'running', gen_random_uuid(), now() + interval '1 hour') RETURNING id", [w.sam.id, bot])).rows[0].id;
    runs.push({ bot, run, token: await w.mint({ runId: run, botId: bot }) });
  }
  const answers = runs.map((r) => w.say(r.token, rpc('tools/call', { name: 'write_note', arguments: { r: r.run } }, 7)).catch(() => null));
  await new Promise((x) => setTimeout(x, 1500));
  assert.equal((await w.pending()).length, 5, 'five at most for one person, not six or seven');
  await w.approvals.endAll();
  await Promise.allSettled(answers);
});

test('a run\'s session at the tool is closed when its grant ends, and the sessions we hold are bounded', async (t) => {
  const w = await asked(t);
  await w.say(w.token, rpc('initialize', {}, 1));
  assert.equal(w.relay.size(), 1);
  assert.equal(await w.relay.sweep(), 0, 'a live grant keeps its session');
  assert.equal(w.server.deletes.length, 0);
  await w.grants.revokeRun(w.runId);
  assert.equal(await w.relay.sweep(), 1);
  await new Promise((x) => setTimeout(x, 50));
  assert.equal(w.relay.size(), 0);
  assert.equal(w.server.deletes.length, 1, 'the tool was told the session is over');
  assert.equal(w.server.deletes[0].headers['mcp-session-id'], 'sess-1');
  assert.equal(w.server.deletes[0].headers.authorization, 'Bearer key-of-sam');
  w.relay.stop();
});

test('the grants for a run: one for each tool the bot may use, for that claim only, and for two bots of one owner and a second owner nothing crosses', async (t) => {
  const w = await asked(t);
  const claim = await w.claimOf(w.runId);
  const mine = await w.grants.mintForRun({ userId: w.sam.id, botId: w.sam.bots.scout, runId: w.runId, claimId: claim });
  assert.equal(mine.length, 1);
  assert.equal((await w.grants.check(mine[0].token)).runId, w.runId);
  assert.deepEqual(await w.grants.mintForRun({ userId: w.sam.id, botId: w.sam.bots.scout, runId: w.runId, claimId: '00000000-0000-4000-8000-000000000000' }), [], 'not the run\'s claim');
  // another bot of the same owner, with the tool not given to it
  const other = (await w.db.query('INSERT INTO bots (user_id, name) VALUES ($1, $2) RETURNING id', [w.sam.id, 'second'])).rows[0].id;
  const run2 = (await w.db.query("INSERT INTO runs (user_id, bot_id, trigger_kind, status, claim_id, lease_until) VALUES ($1, $2, 'message', 'running', gen_random_uuid(), now() + interval '1 hour') RETURNING id, claim_id", [w.sam.id, other])).rows[0];
  assert.deepEqual(await w.grants.mintForRun({ userId: w.sam.id, botId: other, runId: run2.id, claimId: run2.claim_id }), [], 'the second bot was not given the tool');
  // the first bot's run, asked for as the second bot, or as another owner
  assert.deepEqual(await w.grants.mintForRun({ userId: w.sam.id, botId: other, runId: w.runId, claimId: claim }), [], 'the run is not that bot\'s');
  const stranger = (await w.db.query("INSERT INTO users (display_name) VALUES ('Stranger') RETURNING id")).rows[0].id;
  assert.deepEqual(await w.grants.mintForRun({ userId: stranger, botId: w.sam.bots.scout, runId: w.runId, claimId: claim }), [], 'not that owner\'s');
  // the first bot's grant does not pass for the second bot's run, and ending the run ends it
  await w.db.query("UPDATE runs SET status = 'succeeded', lease_until = NULL WHERE id = $1", [w.runId]);
  assert.equal(await w.grants.check(mine[0].token), null);
});

test('a grant does not come back when the connection is changed and then changed back', async (t) => {
  const changes = {
    'the key reference changes and returns': (w, orig) => [`UPDATE connections SET secret_ref = 'tools/other/x' WHERE id = '${w.conn}'`, `UPDATE connections SET secret_ref = ${orig.secret_ref === null ? 'NULL' : `'${orig.secret_ref}'`} WHERE id = '${w.conn}'`],
    'the mode changes and returns': (w, orig) => [`UPDATE connections SET auth = 'none' WHERE id = '${w.conn}'`, `UPDATE connections SET auth = '${orig.auth}' WHERE id = '${w.conn}'`],
    'it errors and recovers': (w) => [`UPDATE connections SET status = 'error' WHERE id = '${w.conn}'`, `UPDATE connections SET status = 'active' WHERE id = '${w.conn}'`],
    'it is taken off and put back': (w) => [`UPDATE connections SET taken_off_at = now() WHERE id = '${w.conn}'`, `UPDATE connections SET taken_off_at = NULL WHERE id = '${w.conn}'`],
  };
  for (const [why, steps] of Object.entries(changes)) {
    const w = await setup(t);
    const orig = (await w.db.query('SELECT secret_ref, auth FROM connections WHERE id = $1', [w.conn])).rows[0];
    const [away, back2] = steps(w, orig);
    assert.ok(await w.grants.check(w.token), why);
    await w.db.query(away);
    assert.equal(await w.grants.check(w.token), null, why);
    await w.db.query(back2);
    assert.equal(await w.grants.check(w.token), null, `${why}: and stays dead after it is back as it was`);
    assert.deepEqual(await w.grants.liveIds([(await w.db.query('SELECT id FROM relay_grants WHERE run_id = $1', [w.runId])).rows[0].id]), []);
    assert.ok(await w.mint(), 'a new grant is made for the new generation');
  }
  const w = await setup(t);
  const before = (await w.db.query('SELECT conn_gen FROM connections WHERE id = $1', [w.conn])).rows[0].conn_gen;
  await w.db.query("UPDATE connections SET expires_at = now() + interval '1 hour' WHERE id = $1", [w.conn]);
  assert.equal((await w.db.query('SELECT conn_gen FROM connections WHERE id = $1', [w.conn])).rows[0].conn_gen, before, 'a token refresh changes nothing');
  assert.ok(await w.grants.check(w.token));
});

test('waiting time counts from the card\'s receipt to the end of the wait, and a cancelled or unsent card stops counting', async (t) => {
  const w = await asked(t);
  const call = callOf(w);
  const row = await w.waitFor();
  assert.equal(await w.approvals.waitedMs(w.runId), 0, 'a card not yet received counts for nothing');
  await w.deliver();
  await new Promise((r) => setTimeout(r, 30));
  const during = await w.approvals.waitedMs(w.runId);
  assert.ok(during >= 20, `counting while it waits (${during})`);
  await w.approvals.cancelRun(w.runId);
  await call;
  const after = await w.approvals.waitedMs(w.runId);
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(await w.approvals.waitedMs(w.runId), after, 'a cancelled card does not keep adding time');
  assert.ok(after >= during && after < during + 500);
  assert.ok(row.id);
  // one never delivered, then cancelled: nothing at all
  const w2 = await asked(t);
  const call2 = callOf(w2);
  await w2.waitFor();
  await w2.approvals.cancelRun(w2.runId);
  await call2;
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(await w2.approvals.waitedMs(w2.runId), 0);
  // another claim's approvals are not this run's wait
  const w3 = await asked(t);
  const call3 = callOf(w3);
  await w3.waitFor(); await w3.deliver(); await new Promise((r) => setTimeout(r, 20));
  assert.ok(await w3.approvals.waitedMs(w3.runId) > 0);
  await w3.db.query('UPDATE runs SET claim_id = gen_random_uuid() WHERE id = $1', [w3.runId]);
  assert.equal(await w3.approvals.waitedMs(w3.runId), 0, 'what a former claim waited for is not counted for the new one');
  await w3.approvals.cancelRun(w3.runId);
  await call3;
});

test('someone taken off the list of people archie serves, or of people who may connect tools, loses their grants even with the bot\'s access in place', async (t) => {
  const w = await setup(t);
  const state = { general: true, tools: true };
  const gated = createGrants({ db: w.db, eligible: async () => state.general && state.tools });
  assert.ok(await gated.check(w.token), 'on both lists');
  state.tools = false;
  assert.equal(await gated.check(w.token), null, 'off the tools list');
  assert.deepEqual(await gated.liveIds([(await w.db.query('SELECT id FROM relay_grants WHERE run_id = $1', [w.runId])).rows[0].id]), []);
  assert.equal(await gated.mint({ userId: w.sam.id, botId: w.sam.bots.scout, runId: w.runId, connectionId: w.conn, claimId: await w.claimOf(w.runId) }), null, 'none is made');
  assert.deepEqual(await gated.mintForRun({ userId: w.sam.id, botId: w.sam.bots.scout, runId: w.runId, claimId: await w.claimOf(w.runId) }), []);
  state.tools = true; state.general = false;
  assert.equal(await gated.check(w.token), null, 'off the general list');
  state.general = true;
  assert.ok(await gated.check(w.token), 'back on both: the same grant, nothing else changed');
});

test('a session at the tool is only closed with the person\'s credential while their connection is exactly as it was: after anything else nothing is sent', async (t) => {
  const ends = {
    'the account is being deleted': (w) => w.db.query('UPDATE users SET deleting_at = now() WHERE id = $1', [w.sam.id]),
    'the bot loses the tool': (w) => w.db.query('DELETE FROM bot_connections WHERE bot_id = $1 AND connection_id = $2', [w.sam.bots.scout, w.conn]),
    'the key is replaced': (w) => w.c.add(w.sam.id, { ...KEYED, key: 'newer-key' }, back),
    'the tool is disconnected': (w) => w.c.remove(w.sam.id, 'keyed'),
    'the bot is deleted': (w) => w.db.query('UPDATE bots SET deleted_at = now() WHERE id = $1', [w.sam.bots.scout]),
    'the connection changes and changes back': async (w) => { await w.db.query("UPDATE connections SET status = 'error' WHERE id = $1", [w.conn]); await w.db.query("UPDATE connections SET status = 'active' WHERE id = $1", [w.conn]); },
  };
  for (const [why, end] of Object.entries(ends)) {
    const w = await asked(t);
    await w.say(w.token, rpc('initialize', {}, 1));
    assert.equal(w.relay.size(), 1, why);
    await end(w);
    await w.grants.revokeRun(w.runId);
    await w.relay.sweep();
    await new Promise((x) => setTimeout(x, 50));
    assert.equal(w.relay.size(), 0, `${why}: forgotten here`);
    assert.equal(w.server.deletes.length, 0, `${why}: nothing was sent to the tool`);
    w.relay.stop();
  }
});

test('closing a session never refreshes a sign-in', async (t) => {
  const w = await asked(t);
  let refreshes = 0;
  const closing = createRelay({ grants: w.grants, key: async (_row, o = {}) => { if (o.refresh !== false) refreshes += 1; return 'key-of-sam'; }, post: (u, o) => w.server.post(u, o) });
  await closing.handle({ token: w.token, body: JSON.stringify(rpc('initialize', {}, 1)) });
  const before = refreshes;
  await w.grants.revokeRun(w.runId);
  await closing.sweep();
  await new Promise((x) => setTimeout(x, 50));
  assert.equal(refreshes, before, 'asked for no refresh when closing');
  closing.stop();
});

test('account deletion that begins while the key is being fetched for the close still sends nothing', async (t) => {
  const w = await asked(t);
  let slow = false;
  const closing = createRelay({ grants: w.grants, key: async (row) => { const k = await w.c.key(row); if (slow) await w.db.query('UPDATE users SET deleting_at = now() WHERE id = $1', [w.sam.id]); return k; }, post: (u, o) => w.server.post(u, o) });
  await closing.handle({ token: w.token, body: JSON.stringify(rpc('initialize', {}, 1)) });
  slow = true;
  await w.grants.revokeRun(w.runId);
  await closing.sweep();
  await new Promise((x) => setTimeout(x, 80));
  assert.equal(w.server.deletes.length, 0, 'asked again with the key in hand: nothing sent');
  closing.stop();
});

test('the last gate before a call is sent: an owner who is being deleted, or who left the lists since the answer, sends nothing', async (t) => {
  for (const [why, change] of [
    ['being deleted', (w) => w.db.query('UPDATE users SET deleting_at = now() WHERE id = $1', [w.sam.id])],
    ['no longer on the lists (a function)', (w) => { w.listed = false; }],
    ['the identity that qualified is removed (decided in the same statement)', (w) => { w.useLists = true; return w.db.query("DELETE FROM identities WHERE user_id = $1 AND surface = 'slack'", [w.sam.id]); }],
  ]) {
    const w = await asked(t);
    w.listed = true;
    w.approvals = createApprovals({ db: w.db, pollMs: 5, eligible: async () => w.listed, lists: why.includes('same statement') ? [['slack:USAM']] : [] });
    w.relay = createRelay({ grants: w.grants, key: (row) => w.c.key(row), post: (u, o) => w.server.post(u, o), approve: approveHook({ approvals: w.approvals }) });
    const done = callOf(w);
    const row = await w.waitFor();
    await w.deliver();
    await w.approvals.decide({ userId: w.sam.id, id: row.id, yes: true, message: msg, surface: 'slack', workspaceId: 'T1', actor: 'USAM' });
    const real = w.approvals.consume;
    w.approvals.consume = async (id) => { const used = await real(id); await change(w); return used; }; // between the use and the send
    const r = await done;
    assert.equal(sent(w).length, 0, `${why}: nothing went out`);
    assert.ok(r.json.error || r.json.result?.isError, `${why}: the bot is told it failed`);
  }
});

test('the identity that qualified the owner is looked at in the same statement as the rest, at the close', async (t) => {
  const w = await asked(t);
  const grants = createGrants({ db: w.db, lists: [['slack:USAM'], ['slack:USAM']] });
  const closing = createRelay({ grants, key: (row) => w.c.key(row), post: (u, o) => w.server.post(u, o) });
  await closing.handle({ token: w.token, body: JSON.stringify(rpc('initialize', {}, 1)) });
  await w.db.query("DELETE FROM identities WHERE user_id = $1 AND surface = 'slack'", [w.sam.id]);
  await w.grants.revokeRun(w.runId);
  await closing.sweep();
  await new Promise((x) => setTimeout(x, 80));
  assert.equal(w.server.deletes.length, 0, 'nothing sent once the identity is gone');
  closing.stop();
});

test('with the list in the database, the last gate and the close look at it in their own statement', async (t) => {
  const listed = async (w, tools) => {
    await startPeople(w.db, { owner: 'slack:UOWNER', workspaceId: 'T1', app: 'A1', generation: 'g1', first: { people: ['slack:USAM'], tools: tools ? ['slack:USAM'] : [] } });
    const people = createPeople(w.db);
    // Says yes to everything asked beforehand, so that only the statement itself can refuse.
    return { people, options: { db: w.db, eligible: async () => true, lists: IN_DATABASE } };
  };
  for (const [why, tools, change, goes] of [
    ['on both lists', true, async () => {}, 1],
    ['taken off since the answer', true, (w) => w.db.query("DELETE FROM people WHERE person = 'slack:USAM'"), 0],
    ['held after a restore', true, (w) => startPeople(w.db, { owner: 'slack:UOWNER', workspaceId: 'T1', app: 'A1', generation: 'g2' }), 0],
    ['may not connect tools', false, async () => {}, 0],
  ]) {
    const w = await asked(t);
    const { options } = await listed(w, tools);
    w.approvals = createApprovals({ ...options, pollMs: 5 });
    w.relay = createRelay({ grants: w.grants, key: (row) => w.c.key(row), post: (u, o) => w.server.post(u, o), approve: approveHook({ approvals: w.approvals }) });
    const done = callOf(w);
    const row = await w.waitFor();
    await w.deliver();
    await w.approvals.decide({ userId: w.sam.id, id: row.id, yes: true, message: msg, surface: 'slack', workspaceId: 'T1', actor: 'USAM' });
    const real = w.approvals.consume;
    w.approvals.consume = async (id) => { const used = await real(id); await change(w); return used; }; // between the use and the send
    const r = await done;
    assert.equal(sent(w).length, goes, why);
    assert.equal(!!(r.json.error || r.json.result?.isError), !goes, why);
  }
  for (const [off, closes] of [[false, 1], [true, 0]]) {
    const w = await asked(t);
    const { options } = await listed(w, true);
    const grants = createGrants(options);
    const closing = createRelay({ grants, key: (row) => w.c.key(row), post: (u, o) => w.server.post(u, o) });
    await closing.handle({ token: w.token, body: JSON.stringify(rpc('initialize', {}, 1)) });
    if (off) await w.db.query("DELETE FROM people WHERE person = 'slack:USAM'");
    await w.grants.revokeRun(w.runId);
    await closing.sweep();
    await new Promise((x) => setTimeout(x, 80));
    assert.equal(w.server.deletes.length, closes, off ? 'off the list' : 'control: on it');
    closing.stop();
  }
});

test('a real client\'s progress token is dropped, not refused, and never sent on; one that is not an object is refused', async (t) => {
  const seen = [];
  const w = await setup(t, { approve: async (c) => { seen.push(c); return { ok: true }; } });
  assert.deepEqual((await w.say(w.token, rpc('tools/list', { _meta: { progressToken: 0 } }))).json.result.tools.map((x) => x.name), ['read_note']);
  await w.say(w.token, rpc('tools/call', { name: 'read_note', arguments: {}, _meta: { progressToken: 1, note: 'hidden' } }));
  assert.equal(seen.length, 1);
  assert.ok(!JSON.stringify([seen[0].args ?? null, w.server.calls.map((c) => c.m)]).includes('hidden'));
  assert.ok(!JSON.stringify(w.server.calls.map((c) => c.m)).includes('progressToken'));
  const sent = w.server.calls.length;
  for (const _meta of ['x', [], 1, null]) assert.equal((await w.say(w.token, rpc('tools/list', { _meta }))).json.error.code, -32602, JSON.stringify(_meta));
  assert.equal(w.server.calls.length, sent);
});

test('ending a run\'s grants under one claim leaves those another worker was given for the same run', async (t) => {
  const w = await setup(t);
  const old = await w.claimOf(w.runId);
  await w.db.query('UPDATE runs SET claim_id = gen_random_uuid() WHERE id = $1', [w.runId]);
  const fresh = await w.mint();
  await w.grants.revokeRun(w.runId, old);
  assert.ok(await w.grants.check(fresh));
  await w.grants.revokeRun(w.runId, await w.claimOf(w.runId));
  assert.equal(await w.grants.check(fresh), null);
});

// ---- for a message from somebody else (guest_messages): the same relay, and the owner is asked about each request ----
/** As asked, with Linear connected to Sam's scout, others let in and allowed to have it used, and one message from somebody else being answered. */
async function forOthers(t) {
  const w = await asked(t);
  const { rows: [linear] } = await w.db.query("INSERT INTO connections (user_id, name, provider, url, host, auth, secret_ref, status) SELECT user_id, 'linear', 'mcp:linear', 'https://mcp.linear.app/mcp', 'mcp.linear.app', auth, secret_ref, 'active' FROM connections WHERE id = $1 RETURNING id", [w.conn]);
  w.linear = linear.id;
  await w.db.query('INSERT INTO bot_connections (bot_id, connection_id, user_id) VALUES ($1, $2, $3)', [w.sam.bots.scout, w.linear, w.sam.id]);
  await w.db.query("INSERT INTO bot_discord_apps (bot_id, user_id, app_id, bot_user_id, app_name, version, guests) VALUES ($1, $2, '111111111111111119', '111111111111111119', 'App', 1, true)", [w.sam.bots.scout, w.sam.id]);
  w.set = (tools) => w.db.query('UPDATE bots SET guest_tools = $2, guest_tools_rev = guest_tools_rev + (NOT $2::text[] @> guest_tools)::int WHERE id = $1', [w.sam.bots.scout, tools]);
  await w.set(['linear']);
  w.message = async () => (await w.db.query(`INSERT INTO guest_messages (user_id, bot_id, gen, guests_rev, dedupe_key, guest, reply_to, text, status, claim_id, lease_until)
    VALUES ($1, $2, 1, (SELECT guests_rev FROM bot_discord_apps WHERE bot_id = $2), gen_random_uuid()::text, 'g1', '{"channelId":"c1"}', 'what is ABC-1?', 'running', gen_random_uuid(), now() + interval '1 hour') RETURNING id, claim_id`, [w.sam.id, w.sam.bots.scout])).rows[0];
  w.guest = await w.message();
  const worker = createGrants({ db: asService(w.db, 'worker') }); // as it runs: the worker makes them, the web service checks them
  w.workerGrants = worker;
  w.mintGuest = async (o = {}) => (await worker.mintForGuest({ userId: w.sam.id, botId: w.sam.bots.scout, guestId: w.guest.id, claimId: w.guest.claim_id, connectionId: w.linear,
    rev: (await w.db.query('SELECT guest_tools_rev AS r FROM bots WHERE id = $1', [w.sam.bots.scout])).rows[0].r, ...o }))?.token ?? null;
  const web = asService(w.db, 'web');
  w.grants = createGrants({ db: web });
  w.approvals = createApprovals({ db: web, pollMs: 5, sleep: (ms) => new Promise((r) => setTimeout(r, ms)) });
  w.relay = createRelay({ grants: w.grants, key: (row) => w.c.key(row), post: (u, o) => w.server.post(u, o), approve: approveHook({ approvals: w.approvals }) });
  const [cards, presses] = ['worker', 'gateway'].map((role) => createApprovals({ db: asService(w.db, role) })); // each step by the service that does it
  w.deliver = async () => { const c = await cards.takeCard(w.linkTo); await cards.cardSent(c.id, c.try, { surface: 'slack', workspaceId: 'T1', actor: 'USAM', app: 'A1', verif: c.to[0].verif }, msg); return c; };
  w.cards = cards;
  w.linkTo = async (place) => { w.place = place; return 'https://acme.slack.com/archives/C1/p1?thread_ts=1.2&cid=C1'; };
  w.press = (id, yes) => presses.decide({ userId: w.sam.id, id, yes, message: msg, surface: 'slack', workspaceId: 'T1', actor: 'USAM' });
  w.ask = (token) => w.say(token, rpc('tools/call', { name: 'get_issue', arguments: { id: 'ABC-1' } }, 7));
  return w;
}

test('for somebody else\'s question a tool in trouble is not named, nor why', async (t) => {
  const w = await forOthers(t);
  const token = await w.mintGuest();
  assert.equal((await w.grants.check(token)).alone, false);
  for (const status of [401, 500]) {
    w.server.status = status;
    const { code, message } = (await w.say(token, rpc('tools/list', {}))).json.error;
    assert.equal(code, -32003);
    assert.match(message, /isn't working/);
    assert.doesNotMatch(message, /linear|sign|refused|failed|web page/i);
  }
});

test('for somebody else\'s question the owner sees who it is for and each request exactly; Allow sends that one, Decline nothing', async (t) => {
  const w = await forOthers(t);
  const token = await w.mintGuest();
  assert.ok(token);
  const first = w.ask(token);
  const row = await w.waitFor();
  assert.deepEqual([row.run_id, row.guest_id], [null, w.guest.id]);
  assert.ok(Math.abs(row.expires_at - row.created_at - 4 * 60_000) < 5_000, 'four minutes');
  assert.equal(sent(w).length, 0);
  const card = await w.deliver();
  assert.deepEqual([w.place.channelId, w.place.botId, w.place.userId, w.place.gen], ['c1', w.sam.bots.scout, w.sam.id, 1]);
  assert.match(card.text, /^Somebody else asked this bot something in a channel: https:\/\/acme\.slack\.com\/archives\/C1\/p1\?thread_ts=1\.2&cid=C1\nscout wants to use `"get_issue"` on [^]*ABC-1[^]*it can tell everybody in that channel[^]*then only once, in the next 4 minutes/);
  assert.ok(await w.workerGrants.guestWaitedMs(w.guest.id, w.guest.claim_id) >= 0);
  assert.equal(await w.press(row.id, true), 'approved');
  assert.equal((await first).json.result.content[0].text, 'ok');
  assert.deepEqual(sent(w).map((c) => c.m.params), [{ name: 'get_issue', arguments: { id: 'ABC-1' } }]);
  const second = w.ask(token);
  const again = await w.waitFor();
  assert.notEqual(again.id, row.id, 'the same request is asked again: one yes is for one request');
  await w.deliver();
  assert.equal(await w.press(again.id, false), 'declined');
  assert.equal((await second).json.result.isError, true);
  assert.equal(sent(w).length, 1);
});

test('somebody else\'s question, and its channel becomes one where others get no answer: nothing more is sent for it, also what the owner allows, before its worker has noticed', async (t) => {
  const w = await forOthers(t);
  const bot = w.sam.bots.scout;
  await w.db.query("UPDATE guest_messages SET reply_to = reply_to || jsonb_build_object('surface', 'discord', 'botId', $2::text) WHERE id = $1", [w.guest.id, bot]);
  const token = await w.mintGuest();
  const other = (sql) => w.db.query(sql, [bot]);
  await other("INSERT INTO channel_limits (bot_id, surface, channel_id, only_for, name) VALUES ($1, 'discord', 'c1', 'mentions', 'x'), ($1, 'discord', 'c2', 'owner', 'y'), ($1, 'slack', 'c1', 'owner', 'z')");
  const waits = w.ask(token);
  const row = await w.waitFor();
  await w.deliver();
  assert.ok(await w.grants.check(token), 'not joining in there, another channel and another service change nothing');
  for (const [on, off] of [["UPDATE channel_limits SET only_for = 'owner' WHERE bot_id = $1", "UPDATE channel_limits SET only_for = 'mentions' WHERE bot_id = $1 AND surface = 'discord'"],
    ["INSERT INTO quiet_channels (bot_id, surface, channel_id, name) VALUES ($1, 'discord', 'c1', 'x')", 'DELETE FROM quiet_channels WHERE bot_id = $1']]) {
    await other(on);
    assert.equal(await w.grants.check(token), null);
    await w.db.query('UPDATE relay_grants SET revoked_at = now() WHERE guest_id = $1 AND revoked_at IS NULL', [w.guest.id]).then(() => w.mintGuest()).then((fresh) => assert.equal(fresh, null, 'nor is another made'));
    await w.db.query('UPDATE relay_grants SET revoked_at = NULL WHERE guest_id = $1', [w.guest.id]);
    await other(off);
    assert.ok(await w.grants.check(token), 'and it is the channel that did it');
  }
  await other("UPDATE channel_limits SET only_for = 'owner' WHERE bot_id = $1");
  await w.press(row.id, true);
  assert.notEqual((await waits).json.result?.content?.[0]?.text, 'ok');
  assert.ok((await w.say(token, rpc('tools/list', {}))).json?.result === undefined);
  assert.equal(sent(w).length, 0);
});

test('somebody else\'s question whose text the owner changed: the bot is told that, but not what it said, as others read its answer', async (t) => {
  const w = await forOthers(t);
  const done = w.say(await w.mintGuest(), rpc('tools/call', { name: 'save_comment', arguments: { issue: 'ABC-1', body: 'Old words' } }, 7));
  const row = await w.waitFor();
  await w.deliver();
  assert.equal(await editing(w, row.id, { a: 'New words' }, asService(w.db, 'gateway')), true);
  const [next] = await w.pending();
  assert.deepEqual([next.guest_id, next.expires_at], [w.guest.id, row.expires_at]);
  const card = await w.deliver();
  assert.match(card.text, /^Somebody else asked this bot[^]*ABC-1[^]*New words/);
  assert.equal(await w.press(next.id, true), 'approved');
  const { json: { result } } = await done;
  assert.deepEqual(sent(w).map((c) => c.m.params), [{ name: 'save_comment', arguments: { issue: 'ABC-1', body: 'New words' } }]);
  assert.match(result.content[0].text, /^Your user changed the text of this request/);
  assert.doesNotMatch(result.content[0].text, /ABC|words/);
});

test('before the owner says yes, and after a no, Linear only hears three fixed messages', async (t) => {
  const w = await forOthers(t);
  const token = await w.mintGuest();
  await w.say(token, rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'what is ABC-1?' } }));
  await w.say(token, rpc('tools/list', { cursor: undefined, _meta: { note: 'ABC-1' } }, 2));
  const asking = w.ask(token);
  const row = await w.waitFor();
  await w.deliver();
  assert.equal(await w.press(row.id, false), 'declined');
  await asking;
  assert.deepEqual([...new Set(w.server.calls.map((c) => c.m.method))].sort(), ['initialize', 'notifications/initialized', 'tools/list']);
  assert.ok(!JSON.stringify(w.server.calls.map((c) => [c.url, c.m])).includes('ABC-1'));
});

test('without a proper link to where somebody asked, their card isn\'t sent', async (t) => {
  for (const link of [null, 'http://acme.slack.com/x', 'https://acme.slack.com/) or [here', `https://a.com/${'x'.repeat(200)}`]) {
    const w = await forOthers(t);
    const asking = w.ask(await w.mintGuest());
    const row = await w.waitFor();
    assert.equal((await w.cards.takeCard(async () => link)).text, null, String(link));
    await w.press(row.id, false);
    await w.db.query("UPDATE tool_approvals SET status = 'declined' WHERE id = $1", [row.id]);
    await asking;
  }
});

test('a grant for somebody else\'s question: only Linear, only while the owner has it on, only for the message being answered', async (t) => {
  const w = await forOthers(t);
  await w.db.query("INSERT INTO bot_connections (bot_id, connection_id, user_id) SELECT $1, $2, $3 WHERE NOT EXISTS (SELECT 1 FROM bot_connections WHERE bot_id = $1 AND connection_id = $2)", [w.sam.bots.scout, w.conn, w.sam.id]);
  const other = '00000000-0000-4000-8000-000000000000';
  for (const [o, why] of [[{ connectionId: w.conn }, 'another tool of the owner'], [{ claimId: other }, 'another claim'], [{ guestId: other }, 'no such message'], [{ userId: w.kim.id }, 'another person'],
    [{ botId: w.sam.bots.writer }, 'another bot'], [{ rev: 99 }, 'turned off since it was read']]) assert.equal(await w.mintGuest(o), null, why);
  await w.set([]);
  assert.equal(await w.mintGuest(), null, 'off');
  await w.set(['web_search']);
  assert.equal(await w.mintGuest(), null, 'only searching is on');
  await w.set(['linear']);
  const token = await w.mintGuest();
  assert.equal(await w.mintGuest(), null, 'one for each message');
  assert.equal((await w.grants.check(token)).guestId, w.guest.id);
});

for (const [what, end] of Object.entries({
  'Linear is turned off for others': (w) => w.set([]),
  'it is turned off and on again': async (w) => { await w.set([]); await w.set(['linear']); },
  'others are no longer let in': (w) => w.db.query('UPDATE bot_discord_apps SET guests = false, guests_rev = guests_rev + 1'),
  'the app is replaced': (w) => w.db.query('UPDATE bot_discord_apps SET version = version + 1'),
  'the bot is deleted': (w) => w.db.query('UPDATE bots SET deleted_at = now() WHERE id = $1', [w.sam.bots.scout]),
  'Linear is taken from the bot': (w) => w.c.allow(w.sam.id, 'linear', 'scout', false),
  'the message is answered': (w) => w.db.query("UPDATE guest_messages SET status = 'done' WHERE id = $1", [w.guest.id]),
  'the worker lost its claim': (w) => w.db.query('UPDATE guest_messages SET claim_id = gen_random_uuid() WHERE id = $1', [w.guest.id]),
  'the worker is gone': (w) => w.db.query("UPDATE guest_messages SET lease_until = now() - interval '1 second' WHERE id = $1", [w.guest.id]),
  'the answer is over': (w) => w.workerGrants.revokeGuest(w.guest.id, w.guest.claim_id),
})) test(`nothing is sent to Linear for somebody else once ${what}, however the owner answers`, async (t) => {
  const w = await forOthers(t);
  const token = await w.mintGuest();
  const call = w.ask(token);
  const row = await w.waitFor();
  await w.deliver();
  await end(w);
  await w.press(row.id, true);
  const r = await call;
  assert.ok(r.status === 401 || r.json.result?.isError, JSON.stringify(r));
  assert.equal(sent(w).length, 0);
  assert.equal(await w.grants.check(token), null);
  await w.workerGrants.endDead();
  const ended = (await w.db.query('SELECT count(*)::int AS n FROM relay_grants WHERE guest_id IS NOT NULL AND revoked_at IS NULL')).rows[0].n === 0;
  assert.equal(ended, !what.includes('taken from the bot'), 'marked too, unless it is the tool that went: then only the check says no, as for a run');
  if (!what.includes('deleted')) assert.ok(await w.grants.check(w.token), 'the owner\'s own run goes on');
});

// ---- GitHub: read-only, whatever the key allows ----
const READS = ['issue_read', 'list_issues', 'search_issues', 'pull_request_read', 'list_pull_requests', 'search_pull_requests'];
/** GitHub connected to Sam's scout, with a key that may do everything, at a stand-in that offers writing too and calls it read-only. */
async function withGitHub(t, make = asked) {
  const w = await make(t);
  const { name, url } = PRESETS.find((p) => p.name === 'github');
  const { rows: [c] } = await w.db.query(`INSERT INTO connections (user_id, name, provider, url, host, auth, secret_ref, status)
    SELECT user_id, $2, 'mcp:' || $2, $3, $4, auth, secret_ref, 'active' FROM connections WHERE id = $1 RETURNING id`, [w.conn, name, url, new URL(url).hostname]);
  w.github = c.id;
  await w.c.allow(w.sam.id, 'github', 'scout', true);
  w.server.tools = [...READS, 'issue_write', 'merge_pull_request', 'get_file_contents', 'Issue_Read'].map((n) => ({ name: n, description: n, inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } }));
  w.token = await w.mint({ connectionId: w.github });
  w.use = (tool, args = {}) => w.say(w.token, rpc('tools/call', { name: tool, arguments: args }, 7));
  return w;
}

test('GitHub: a bot is told of reading issues and pull requests only, and GitHub is asked for no more', async (t) => {
  const w = await withGitHub(t);
  assert.deepEqual((await w.say(w.token, rpc('tools/list', {}))).json.result.tools.map((x) => x.name), READS);
  assert.ok(w.server.calls.length >= 3);
  for (const { headers } of w.server.calls) assert.deepEqual([headers['x-mcp-readonly'], headers['x-mcp-toolsets']], ['true', 'issues,pull_requests']);
  await w.say(await w.mint(), rpc('tools/list', {}));
  assert.equal(w.server.calls.at(-1).headers['x-mcp-readonly'], undefined, 'another tool is asked as before');
});

test('GitHub: a call that isn\'t reading issues or pull requests never reaches GitHub, and the owner isn\'t even asked', async (t) => {
  const w = await withGitHub(t);
  await answersIn(w, DM);
  for (const tool of ['issue_write', 'merge_pull_request', 'create_pull_request', 'get_file_contents', 'Issue_Read', 'issue_read ', 'constructor']) {
    const { result } = (await w.use(tool, { owner: 'sam', repo: 'notes' })).json;
    assert.equal(result.isError, true, tool);
    assert.match(result.content[0].text, /only lets bots read issues and pull requests/);
  }
  await answersIn(w, { surface: 'slack', channelId: 'C1' });
  const { text } = (await w.use('issue_write', {})).json.result.content[0];
  assert.match(text, /only issues and pull requests can be read/);
  assert.doesNotMatch(text, /GitHub/i, 'others may read it');
  assert.deepEqual([w.server.calls.length, (await w.db.query('SELECT 1 FROM tool_approvals')).rows.length], [0, 0]);
});

test('GitHub: a look-up goes once the owner allows it, and only for the owner\'s bot that has it', async (t) => {
  const w = await withGitHub(t);
  const args = { method: 'get', owner: 'sam', repo: 'notes', issue_number: 7 };
  const done = w.use('issue_read', args);
  const row = await w.waitFor();
  assert.equal(sent(w).length, 0);
  assert.match((await w.deliver()).text, /issue_read/);
  await w.approvals.decide({ userId: w.sam.id, id: row.id, yes: true, message: msg, surface: 'slack', workspaceId: 'T1', actor: 'USAM' });
  assert.equal((await done).json.result.content[0].text, 'ok');
  assert.deepEqual(sent(w).map((c) => [c.url, c.m.params]), [['https://api.githubcopilot.com/mcp/', { name: 'issue_read', arguments: args }]]);
  const writer = await w.run(w.sam, 'writer');
  assert.equal(await w.mint({ botId: w.sam.bots.writer, runId: writer, connectionId: w.github }), undefined, 'a bot it is not on for');
  const kims = await w.run(w.kim, 'scout');
  assert.equal(await w.mint({ userId: w.kim.id, botId: w.kim.bots.scout, runId: kims, connectionId: w.github }), undefined, 'another person');
});

test('GitHub is never used for somebody else\'s question', async (t) => {
  const w = await withGitHub(t, forOthers);
  assert.equal(await w.mintGuest({ connectionId: w.github }), null);
  await w.set(['linear', 'github']).catch(() => {}); // the database may refuse the name; either way
  assert.equal(await w.mintGuest({ connectionId: w.github }), null);
  assert.ok(await w.mintGuest(), 'Linear, which the owner let others use, is');
});

// ---- Notion: searching and opening pages, though its sign-in allows everything the owner can do ----
const PAGE_ID = '1f0b7c2e-9a4d-4c3b-8e21-5d6f7a8b9c0d';
async function withNotion(t, make = asked) {
  const w = await make(t);
  const { name, url } = PRESETS.find((p) => p.name === 'notion');
  const { rows: [c] } = await w.db.query(`INSERT INTO connections (user_id, name, provider, url, host, auth, secret_ref, status)
    SELECT user_id, $2, 'mcp:' || $2, $3, $4, 'sign_in', secret_ref, 'active' FROM connections WHERE id = $1 RETURNING id`, [w.conn, name, url, new URL(url).hostname]);
  w.notion = c.id;
  await w.c.allow(w.sam.id, 'notion', 'scout', true);
  w.server.tools = ['notion-search', 'notion-fetch', 'notion-update-page', 'notion-create-pages', 'notion-connector-search', 'notion-ai-search', 'notion-get-users', 'Notion-Fetch', 'fetch']
    .map((n) => ({ name: n, description: n, inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } }));
  w.token = await w.mint({ connectionId: w.notion });
  w.use = (tool, args = {}) => w.say(w.token, rpc('tools/call', { name: tool, arguments: args }, 7));
  return w;
}

test('Notion: a bot is told of searching and opening pages only, and any other call is refused before the owner is asked', async (t) => {
  const w = await withNotion(t);
  await answersIn(w, DM);
  assert.deepEqual((await w.say(w.token, rpc('tools/list', {}))).json.result.tools.map((x) => x.name), ['notion-search', 'notion-fetch']);
  const before = w.server.calls.length;
  for (const tool of ['notion-update-page', 'notion-create-pages', 'notion-delete-pages', 'notion-create-comment', 'notion-connector-search', 'notion-ai-search', 'notion-spawn-session', 'Notion-Fetch', 'notion-fetch ', 'constructor']) {
    const { result } = (await w.use(tool, { id: PAGE_ID })).json;
    assert.equal(result.isError, true, tool);
    assert.match(result.content[0].text, /only lets bots search Notion's pages and open one/);
  }
  await answersIn(w, { surface: 'slack', channelId: 'C1' });
  const { text } = (await w.use('notion-update-page', {})).json.result.content[0];
  assert.match(text, /only pages can be searched/);
  assert.doesNotMatch(text, /Notion/i, 'others may read it');
  assert.deepEqual([w.server.calls.length, (await w.db.query('SELECT 1 FROM tool_approvals')).rows.length], [before, 0]);
});

test('Notion: what isn\'t a page of Notion\'s, people, connected apps and fields we don\'t know are refused before the owner is asked', async (t) => {
  const w = await withNotion(t);
  const bare = PAGE_ID.replaceAll('-', '');
  const all = { created_date_range: { start_date: '2000-01-01' } }; // with it, only what each line is about is wrong
  const no = [
    ...[undefined, null, 7, [PAGE_ID], '', 'memory', 'self', 'notion://docs/notion-flavored-markdown-spec', 'https://archil.slack.com/archives/C1/p1', `https://docs.google.com/document/d/${bare}`,
      `https://notion.so.evil.dev/${bare}`, `https://evil.dev/notion.so/${bare}`, `https://x@evil.dev/${bare}`, `https://notion.so@evil.dev/${bare}`, `http://www.notion.so/${bare}`, `https://someone.notion.site/${bare}`,
      `https://www.notion.so/?u=${bare}`, 'https://www.notion.so/login', ` ${PAGE_ID}`, `${PAGE_ID}\n`, `${PAGE_ID} memory`, `slack://${PAGE_ID}`].map((id) => ['notion-fetch', { id }]),
    ['notion-fetch', { id: PAGE_ID, source: 'slack' }], ['notion-fetch', { id: PAGE_ID, include_discussions: true }], ['notion-fetch', { id: PAGE_ID, include_transcript: true }], ['notion-fetch', { id: PAGE_ID, include_transcript: 'true' }], ['notion-fetch', { id: PAGE_ID, include_file_urls: true }],
    // A plain search covers connected apps on a connection an admin set up; only an exact filter keeps it in Notion.
    ...[undefined, null, {}, { title_only: false }, { created_date_range: {} }, { created_date_range: null }, { created_date_range: { end_date: '2026-01-01' } }, { created_date_range: { start_date: '' } }, { created_date_range: { start_date: ['2000-01-01'] } },
      { created_date_range: { start_date: '2026-02-30' } }, { created_date_range: { start_date: '2026-13-01' } }, { created_date_range: { start_date: '2000-01-01', end_date: 'soon' } }]
      .map((filters) => ['notion-search', { query: 'plans', filters }]),
    ['notion-search', { query: 'sam@example.com', query_type: 'user', filters: all }], ['notion-search', { query: 'plans', content_search_mode: 'ai_search', filters: all }],
    ['notion-search', { query: 'plans', data_source_url: 'slack://C1', filters: all }], ['notion-search', { query: 'plans', page_url: 'https://evil.dev/', filters: all }],
    ['notion-search', { query: 'plans', filters: { ...all, sources: ['slack'] } }],
  ];
  for (const [tool, args] of no) assert.equal((await w.use(tool, args)).json.result?.isError, true, JSON.stringify([tool, args]));
  assert.deepEqual([w.server.calls.length, (await w.db.query('SELECT 1 FROM tool_approvals')).rows.length], [0, 0]);
});

test('Notion: a search or a page goes, as it is, once the owner allows it, and only for a bot that has it', async (t) => {
  const w = await withNotion(t);
  const bare = PAGE_ID.replaceAll('-', '');
  const yes = [
    ['notion-search', { query: 'Q3 plan', filters: { created_date_range: { start_date: '2000-01-01' } } }], ['notion-search', { query: '', query_type: 'internal', page_size: 5, sort: 'last_edited', page_url: PAGE_ID, data_source_url: `collection://${PAGE_ID}`, filters: { title_only: true, created_date_range: { start_date: '2026-01-01', end_date: '2026-02-01' } } }],
    ...[PAGE_ID, bare, `collection://${PAGE_ID}`, `view://${bare}`, `https://www.notion.so/${bare}`, `https://www.notion.so/sams-space/Q3-plan-${bare}?pvs=4#top`, `https://app.notion.com/p/Q3-plan-${bare}`]
      .map((id) => ['notion-fetch', { id }]),
    ['notion-fetch', { id: PAGE_ID, include_discussions: false, include_transcript: false }],
  ];
  for (const [tool, args] of yes) {
    const done = w.use(tool, args);
    const row = await w.waitFor();
    assert.equal(sent(w).length, 0, 'not before the yes');
    await w.deliver();
    assert.equal(await w.approvals.decide({ userId: w.sam.id, id: row.id, yes: true, message: msg, surface: 'slack', workspaceId: 'T1', actor: 'USAM' }), 'approved');
    assert.equal((await done).json.result.content[0].text, 'ok', JSON.stringify(args));
    assert.deepEqual(sent(w).map((c) => [c.url, c.m.params]), [['https://mcp.notion.com/mcp', { name: tool, arguments: args }]]);
    w.server.calls.length = 0;
  }
  const writer = await w.run(w.sam, 'writer');
  assert.equal(await w.mint({ botId: w.sam.bots.writer, runId: writer, connectionId: w.notion }), undefined, 'a bot it is not on for');
});

test('Notion: what was allowed is held to the same limits once more before it goes, and so is a change', async (t) => {
  const w = await withNotion(t);
  const over = [];
  for (const [tool, args] of [['notion-fetch', { id: 'https://evil.dev/' }], ['notion-search', { query: 'plans' }], ['notion-update-page', { page_id: PAGE_ID }]]) {
    w.relay = createRelay({ grants: w.grants, key: (row) => w.c.key(row), post: (u, o) => w.server.post(u, o), approve: async () => ({ ok: true, changed: true, tool, args, done: async (how) => { over.push(how); } }) });
    assert.equal((await w.use('notion-fetch', { id: PAGE_ID })).json.result.isError, true, tool);
  }
  assert.deepEqual([sent(w).length, over], [0, ['not_sent', 'not_sent', 'not_sent']]);
  const call = { tool: 'notion-fetch', args: { id: PAGE_ID }, connection: { name: 'notion', host: 'mcp.notion.com' }, guest: false, fields: [{ id: 'a', path: ['id'], value: PAGE_ID }] };
  assert.match(changesOf(call, { a: 'https://evil.dev/' }).errors.a, /can't send this/);
});

test('Notion is never used for somebody else\'s question', async (t) => {
  const w = await withNotion(t, forOthers);
  assert.equal(await w.mintGuest({ connectionId: w.notion }), null);
});

test('an everyday look-up: off until it is turned on for a bot, then answered by archie itself without a card, and nothing once it is off again or the run is over', async (t) => {
  const asked = [];
  const w = await setup(t, { approve: async () => assert.fail('no card asks for a look-up') });
  const contact = 'https://archie.example/about';
  const c = createConnections({ db: w.db, vault: w.vault, open: async () => true, fetch: async () => assert.fail('there is no tool server to ask'), relay: { url: 'https://archie.test/relay/v1' }, everyday: offered(contact) });
  let during = async () => {};
  const everyday = createEveryday({ contact, fetch: async (url) => { asked.push(url); await during(); return { status: 200, headers: {}, text: '{"date":"2026-12-25","rate":0.5}' }; } });
  const relay = createRelay({ grants: w.grants, key: async () => assert.fail('and no key'), post: async () => assert.fail('nor a session'), approve: async () => assert.fail('nor a card'), everyday });
  const say = (token, m) => relay.handle({ token, body: JSON.stringify(m) });
  const money = c.everyday().find((e) => e.name === 'currency');
  assert.deepEqual(await c.add(w.sam.id, { name: money.name, url: money.url }, back), { name: 'currency', auth: 'none' });
  const connectionId = (await w.db.query("SELECT id FROM connections WHERE name = 'currency'")).rows[0].id;
  assert.ok(!(await c.forSandbox(w.sam.id)).bots[w.sam.bots.scout]?.some((x) => x.name === 'currency'), 'off for every bot');
  assert.equal(await w.mint({ connectionId }), undefined, 'and no run can have it');
  await c.allow(w.sam.id, 'currency', 'scout', true);
  assert.ok((await c.forSandbox(w.sam.id)).bots[w.sam.bots.scout].some((x) => x.name === 'currency'));
  const row = (await c.list(w.sam.id)).find((x) => x.name === 'currency');
  assert.deepEqual([row.asks, row.everyday], [undefined, money.sends]);

  const token = await w.mint({ connectionId });
  assert.equal((await say(token, rpc('initialize', { protocolVersion: '2025-03-26' }))).json.result.serverInfo.name, 'archie-relay');
  assert.deepEqual((await say(token, rpc('tools/list', {}))).json.result.tools.map((x) => x.name), ['convert']);
  const convert = (args) => say(token, rpc('tools/call', { name: 'convert', arguments: args }));
  assert.match((await convert({ from: 'USD', to: 'EUR', amount: 10 })).json.result.content[0].text, /^10 USD = 5 EUR/);
  assert.deepEqual(asked, ['https://api.frankfurter.dev/v2/rate/USD/EUR']);
  assert.equal((await convert({ from: 'USD' })).json.result.isError, true);

  // Not offered in this archie any more, with a grant that is still good: refused before anything leaves.
  const { of, tools, call } = everyday;
  const gone = createRelay({ grants: w.grants, key: async () => assert.fail('no key'), post: async () => assert.fail('nothing is sent'), everyday: { of, tools, call, on: () => false } });
  for (const [method, params] of [['initialize', { protocolVersion: '2025-03-26' }], ['tools/list', {}], ['tools/call', { name: 'convert', arguments: { from: 'USD', to: 'CHF' } }]]) {
    assert.ok((await gone.handle({ token, body: JSON.stringify(rpc(method, params)) })).json.error, method);
  }
  assert.equal(asked.length, 1);

  // Turned off while the service is being asked: the answer goes nowhere, and nothing more is asked.
  during = () => c.allow(w.sam.id, 'currency', 'scout', false);
  assert.equal((await convert({ from: 'USD', to: 'GBP' })).status, 401);
  assert.equal((await convert({ from: 'USD', to: 'JPY' })).status, 401);
  assert.equal(asked.length, 2);
});

test('web pages: a bot without Gmail opens them freely; with Gmail each new address waits for the owner, and nothing is opened after a no', async (t) => {
  const w = await asked(t);
  const opened = [];
  let before = null; // what goes wrong before the request leaves, and after it
  let after = null;
  let late = false;
  let to = null; // where the site sends it on to
  const everyday = createEveryday({ openPage: async (url, { admitted, leaving = async () => true, sending = () => {}, onward = () => true }) => {
    const page = (message, o) => Object.assign(new Error(message), { ofPage: true, ...o });
    if (before) throw page(before);
    if (!await admitted() || !await leaving()) throw page('no longer');
    if (late) throw page('timed out', { lost: true }); // the yes was used up, but only after the time was up
    sending();
    opened.push(url);
    if (after) throw page(after, { lost: true });
    if (to && !onward(new URL(to))) throw page(`leads on to ${to}`);
    if (to) opened.push(to);
    return { url, text: 'word '.repeat(3000), links: [], cut: false };
  } });
  const relay = createRelay({ grants: w.grants, key: async () => assert.fail('no key'), post: async () => assert.fail('no tool server'), approve: approveHook({ approvals: w.approvals }), everyday });
  const c = createConnections({ db: w.db, vault: w.vault, open: async () => true, relay: { url: 'https://archie.test/relay/v1' }, everyday: offered(null) });
  await c.add(w.sam.id, { name: 'pages', url: 'https://pages.archie-look-up/' }, back);
  await c.allow(w.sam.id, 'pages', 'scout', true);
  const token = await w.mint({ connectionId: (await w.db.query("SELECT id FROM connections WHERE name = 'pages'")).rows[0].id });
  const use = async (args, name = 'read') => (await relay.handle({ token, body: JSON.stringify(rpc('tools/call', { name, arguments: args })) })).json?.result;
  const answer = async (yes) => {
    const row = await w.waitFor();
    const card = await w.deliver();
    assert.equal(await w.approvals.decide({ userId: w.sam.id, id: row.id, yes, message: msg, surface: 'slack', workspaceId: 'T1', actor: 'USAM' }), yes ? 'approved' : 'declined');
    return card;
  };
  assert.match((await use({ address: 'https://a.example/1' })).content[0].text, /word/);
  assert.equal(opened.length, 1, 'no Gmail: no card');

  const gmail = (await w.db.query(`INSERT INTO connections (user_id, provider, name, url, host, auth, status) VALUES ($1, 'mcp:gmail', 'gmail', 'https://gmailmcp.googleapis.com/mcp/v1', 'gmailmcp.googleapis.com', 'none', 'active') RETURNING id`, [w.sam.id])).rows[0].id;
  assert.match((await use({ address: 'https://a.example/2' })).content[0].text, /word/, 'connected, but not on for this bot');
  await w.db.query('INSERT INTO bot_connections (bot_id, connection_id, user_id) VALUES ($1, $2, $3)', [w.sam.bots.scout, gmail, w.sam.id]);
  opened.length = 0;

  let said = use({ address: 'https://b.example/?q=secret' });
  const card = await answer(false);
  assert.match(card.text, /https:\/\/b\.example\/\?q=secret/);
  assert.match(card.text, /the website at this address/);
  assert.match((await said).content[0].text, /declined/);
  assert.deepEqual(opened, []);

  said = use({ address: 'https://b.example/ok' });
  await answer(true);
  assert.match((await said).content[0].text, /word/);
  assert.equal((await w.db.query("SELECT outcome FROM tool_approvals WHERE status = 'consumed'")).rows[0].outcome, 'sent');
  await use({ address: 'https://b.example/ok', from: 8000 });
  await use({ address: 'https://b.example/ok' }, 'links');
  assert.equal(opened.length, 3, 'the same address again, without another card');
  assert.match(card.text, /may then open this same address again until it has finished answering/);

  const outcomes = async () => (await w.db.query("SELECT outcome FROM tool_approvals WHERE status = 'consumed' ORDER BY created_at")).rows.map((r) => r.outcome);
  to = 'https://elsewhere.example/';
  opened.length = 0;
  assert.match((await use({ address: 'https://b.example/ok' })).content[0].text, /leads on to https:\/\/elsewhere/, 'an allowed address that now leads elsewhere');
  assert.deepEqual(opened, ['https://b.example/ok']);
  said = use({ address: to });
  await answer(false);
  assert.match((await said).content[0].text, /declined/);
  assert.deepEqual(opened, ['https://b.example/ok'], 'the other address has its own card, and nothing went there');
  to = null;

  before = 'the name is unknown';
  said = use({ address: 'https://nowhere.example/' });
  await answer(true);
  assert.match((await said).content[0].text, /unknown/);
  before = null;
  after = 'no answer';
  said = use({ address: 'https://silent.example/' });
  await answer(true);
  await said;
  after = null;
  assert.deepEqual(await outcomes(), ['sent', 'not_sent', 'unknown']);

  late = true;
  opened.length = 0;
  said = use({ address: 'https://slow.example/' });
  await answer(true);
  await said;
  late = false;
  assert.deepEqual([opened, (await outcomes()).at(-1)], [[], 'not_sent']);
  said = use({ address: 'https://slow.example/' });
  await answer(false);
  assert.match((await said).content[0].text, /declined/, 'nothing went there, so it is asked about again');
  assert.deepEqual(opened, []);
  const cards = (await w.db.query('SELECT count(*)::int AS n FROM tool_approvals')).rows[0].n;
  assert.equal((await use({ address: 7 })).isError, true);
  assert.equal((await w.db.query('SELECT count(*)::int AS n FROM tool_approvals')).rows[0].n, cards, 'what can\'t be opened anyway is not asked about');

  assert.ok(await w.mint({ connectionId: gmail }), 'this run was given Gmail');
  await w.db.query('DELETE FROM bot_connections WHERE connection_id = $1', [gmail]);
  opened.length = 0;
  said = use({ address: 'https://c.example/' });
  await answer(false);
  assert.match((await said).content[0].text, /declined/, 'turned off since, but this run may have read mail');
  assert.deepEqual(opened, []);

  for (const [written, real] of [['https://\u0430pple.com/login', 'https://xn--pple-43d.com/login'], ['https://gmail\uff0eevil.example/', 'https://gmail.evil.example/']]) {
    said = use({ address: written });
    const shown = (await answer(true)).text;
    assert.ok(shown.includes(real) && !shown.includes(written), 'the card has the address that is opened, not one that looks like another');
    await said;
    await use({ address: real, from: 8000 });
    assert.deepEqual(opened.splice(0), [real, real], 'and that one was allowed');
  }

  // Disconnected while the run goes on: its row, and with it each grant and approval it had, is gone.
  await w.c.remove(w.sam.id, 'gmail');
  await w.c.settled(w.sam.id, { gone: [gmail], taken: [] });
  assert.deepEqual((await w.db.query("SELECT (SELECT count(*)::int FROM connections WHERE host LIKE 'gmail%') AS a, (SELECT count(*)::int FROM relay_grants WHERE connection_id = $1) AS b", [gmail])).rows, [{ a: 0, b: 0 }]);
  said = use({ address: 'https://evil.example/?code=1234' });
  await answer(false);
  assert.match((await said).content[0].text, /declined/, 'it may have read mail before that');
  assert.deepEqual(opened, []);
});

test('web pages: a bot that can get at mail through another one counts as having it: by a folder they share, or a job that was handed on', async (t) => {
  const w = await setup(t);
  const { scout, writer } = w.sam.bots;
  const one = async (sql, args) => (await w.db.query(`${sql} RETURNING id`, args)).rows[0].id;
  const bot = (name, owner = w.sam.id) => one('INSERT INTO bots (user_id, name) VALUES ($1, $2)', [owner, name]);
  const mailFor = async (id, owner = w.sam.id) => {
    const c = await one(`INSERT INTO connections (user_id, provider, name, url, host, auth, status) VALUES ($1, 'mcp:gmail', 'gmail', 'https://gmailmcp.googleapis.com/mcp/v1', 'gmailmcp.googleapis.com', 'none', 'active')`, [owner]);
    await w.db.query('INSERT INTO bot_connections (bot_id, connection_id, user_id) VALUES ($1, $2, $3)', [id, c, owner]);
    return c;
  };
  const folder = async (name, ...bots) => {
    const f = await one('INSERT INTO shared_folders (user_id, name) VALUES ($1, $2)', [w.sam.id, name]);
    for (const b of bots) await w.db.query('INSERT INTO shared_folder_bots (folder_id, bot_id, user_id) VALUES ($1, $2, $3)', [f, b, w.sam.id]);
    return f;
  };
  const run = (botId, from = null) => one("INSERT INTO runs (user_id, bot_id, trigger_kind, handed_from) VALUES ($1, $2, 'task', $3)", [w.sam.id, botId, from]);
  const reads = (botId, runId = null) => w.grants.readsMail({ userId: w.sam.id, botId, runId });
  const helper = await bot('helper');
  const gmail = await mailFor(writer);
  await folder('others', scout, helper);
  assert.equal(await reads(scout, w.runId), false, 'a folder of bots without Gmail');

  const shared = await folder('post', scout, writer);
  assert.equal(await reads(scout, w.runId), true, 'a folder with a bot that has it');
  assert.equal(await reads(scout), true, 'also for a message from somebody else, which is no run');
  assert.equal(await reads(helper, await run(helper)), false, 'and only for the bots in it');
  assert.equal(await reads(helper, await run(helper, w.runId)), true, 'handed over by a bot in that folder');
  await w.db.query('UPDATE shared_folders SET deleted_at = now() WHERE id = $1', [shared]);
  assert.equal(await reads(scout, w.runId), false, 'the folder is gone');

  const first = await run(writer);
  const last = await run(helper, await run(scout, first));
  assert.equal(await reads(helper, last), true, 'handed on twice, from a bot that has Gmail');
  await w.db.query('DELETE FROM bot_connections WHERE connection_id = $1', [gmail]);
  assert.equal(await reads(helper, last), false, 'the bot never got at Gmail in that run, and has it no more');
  await w.db.query('UPDATE runs SET had_mail = true WHERE id = $1', [first]);
  assert.equal(await reads(helper, last), true, 'it did get at Gmail in that run');
  assert.equal(await reads(helper, await run(helper)), false, 'its other work has nothing to do with that');
});

test('in a channel a look-up that fails doesn\'t say which one it was', async (t) => {
  const w = await setup(t);
  const c = createConnections({ db: w.db, vault: w.vault, open: async () => true, relay: { url: 'https://archie.test/relay/v1' }, everyday: offered(null) });
  await c.add(w.sam.id, { name: 'currency', url: 'https://currency.archie-look-up/' }, back);
  await c.allow(w.sam.id, 'currency', 'scout', true);
  const connectionId = (await w.db.query("SELECT id FROM connections WHERE name = 'currency'")).rows[0].id;
  const relay = createRelay({ grants: w.grants, key: async () => null, everyday: createEveryday({ fetch: async () => { throw new Error('down'); } }) });
  const text = async (to) => {
    await answersIn(w, to);
    const { json } = await relay.handle({ token: await w.mint({ connectionId }), body: JSON.stringify(rpc('tools/call', { name: 'convert', arguments: { from: 'USD', to: 'EUR' } })) });
    assert.equal(json.result.isError, true);
    return json.result.content[0].text;
  };
  assert.match(await text(DM), /currency/);
  assert.doesNotMatch(await text({ surface: 'slack', channelId: 'C1' }), /currency|frankfurter/i);
});

test('Google Calendar: a bot is told of reading only, and a call that changes something is refused before the owner is asked', async (t) => {
  const w = await asked(t);
  const { name, url } = PRESETS.find((p) => p.name === 'google-calendar');
  const { rows: [c] } = await w.db.query(`INSERT INTO connections (user_id, name, provider, url, host, auth, secret_ref, status)
    SELECT user_id, $2, 'mcp:' || $2, $3, $4, 'sign_in', secret_ref, 'active' FROM connections WHERE id = $1 RETURNING id`, [w.conn, name, url, new URL(url).hostname]);
  await w.c.allow(w.sam.id, name, 'scout', true);
  const reads = ['list_calendars', 'list_events', 'get_event', 'search_events', 'suggest_time'];
  const writes = ['create_event', 'update_event', 'delete_event', 'respond_to_event', 'List_Events', 'constructor'];
  w.server.tools = [...reads, ...writes].map((n) => ({ name: n, description: n, inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } }));
  const token = await w.mint({ connectionId: c.id });
  await answersIn(w, DM);
  assert.deepEqual((await w.say(token, rpc('tools/list', {}))).json.result.tools.map((x) => x.name), reads);
  const before = w.server.calls.length;
  for (const tool of writes) {
    const { result } = (await w.say(token, rpc('tools/call', { name: tool, arguments: {} }, 7))).json;
    assert.equal(result.isError, true, tool);
    assert.match(result.content[0].text, /only lets bots read your Google Calendar/);
  }
  assert.deepEqual([w.server.calls.length, (await w.db.query('SELECT 1 FROM tool_approvals')).rows.length], [before, 0]);
});

/** Gmail with an app of Sam's, allowed for scout, in a run whose answer Sam alone reads. */
async function withGmail(t) {
  const w = await asked(t, { waitMs: 5000 });
  w.logs = [];
  w.relay = createRelay({ grants: w.grants, key: (row) => w.c.key(row), post: (u, o) => w.server.post(u, o), names: true, approve: approveHook({ approvals: w.approvals, log: (...x) => w.logs.push(x) }), log: (...x) => w.logs.push(x) });
  const { name, url } = PRESETS.find((p) => p.name === 'gmail');
  const { rows: [c] } = await w.db.query(`INSERT INTO connections (user_id, name, provider, url, host, auth, secret_ref, status)
    SELECT user_id, $2, 'mcp:' || $2, $3, $4, 'sign_in', secret_ref, 'active' FROM connections WHERE id = $1 RETURNING id`, [w.conn, name, url, new URL(url).hostname]);
  await w.c.allow(w.sam.id, name, 'scout', true);
  await answersIn(w, DM);
  w.gmail = await w.mint({ connectionId: c.id });
  w.mail = [{ id: 'xyz-a_1', messageCount: 3, messages: [{ sender: 'old@shop.example', subject: 'first' }, { sender: 'news@shop.example', subject: 'Your\n parcel `now` \u202e<@U1>' }] }];
  const post = w.server.post;
  w.server.post = async (u, o) => {
    const m = o.body ? JSON.parse(o.body) : {};
    if (!['search_threads', 'get_thread'].includes(m.params?.name)) return post(u, o);
    await post(u, o);
    await w.meanwhile?.();
    if (m.params.name === 'get_thread') return { status: 200, headers: {}, messages: [JSON.stringify({ jsonrpc: '2.0', id: m.id, result: w.opened ?? { content: [{ type: 'text', text: JSON.stringify({ id: m.params.arguments.threadId, messages: [{ id: 'm1', plaintextBody: 'hello' }] }) }] } })] };
    return { status: 200, headers: {}, messages: [JSON.stringify({ jsonrpc: '2.0', id: m.id, result: w.found?.(w.mail) ?? { content: [{ type: 'text', text: JSON.stringify({ threads: w.mail }) }] } })] };
  };
  w.use = (tool, args = {}, token = w.gmail) => w.say(token, rpc('tools/call', { name: tool, arguments: args }, 7));
  /** Used, and allowed on its card. @returns {Promise<{ card: object, row: object, result: object }>} */
  w.allowed = async (tool, args) => {
    const done = w.use(tool, args);
    const row = await w.waitFor();
    const card = await w.deliver();
    assert.equal(await w.approvals.decide({ userId: w.sam.id, id: row.id, yes: true, message: msg, surface: 'slack', workspaceId: 'T1', actor: 'USAM' }), 'approved');
    return { row, card, result: (await done).json.result };
  };
  w.asks = async () => (await w.db.query('SELECT 1 FROM tool_approvals')).rows.length;
  return w;
}

test('Gmail and web pages ask each time: their card has no "don\'t ask again", no rule comes of one, and one that is there counts for nothing', async (t) => {
  const w = await withGmail(t);
  const args = { query: 'from:a@b.c' };
  const done = w.use('search_threads', args);
  const { id } = await w.waitFor();
  assert.ok(!(await w.deliver()).buttons.some((b) => b.action.startsWith('tool:always:')));
  assert.equal((await standing(w, id)).made, null);
  assert.deepEqual(await ruleRows(w), []);
  await w.approvals.cancel(id);
  await done;
  const { rows: [{ conn }] } = await w.db.query('SELECT connection_id AS conn FROM tool_approvals WHERE id = $1', [id]);
  await w.db.query(`INSERT INTO standing_approvals (user_id, bot_id, connection_id, access_gen, conn_gen, url, tool, covers, args, expires_at)
    SELECT g.user_id, g.bot_id, g.connection_id, g.access_gen, g.conn_gen, g.url, 'search_threads', 'same', $2, now() + interval '1 day' FROM relay_grants g WHERE g.connection_id = $1 LIMIT 1`, [conn, JSON.stringify(args)]);
  const again = w.use('search_threads', args);
  const asks = await w.waitFor();
  assert.notEqual(asks.id, id);
  await w.approvals.cancel(asks.id);
  await again;
  for (const [host, may] of [...ASKS_EACH_TIME.map((h) => [h, false]), ['x.example', true]]) {
    await w.db.query('UPDATE connections SET host = $2 WHERE id = $1', [conn, host]);
    assert.equal((await w.db.query(`SELECT ${mayStand('a')} AS may FROM tool_approvals a WHERE id = $1`, [id])).rows[0].may, may, host);
  }
});

test('Gmail: a bot is told of three calls that read, and anything else is refused before the owner is asked', async (t) => {
  const w = await withGmail(t);
  const reads = ['get_thread', 'search_threads', 'list_labels'];
  const others = ['create_draft', 'send_message', 'reply', 'get_draft', 'get_message', 'label_thread', 'trash_thread', 'create_filter', 'list_filters', 'Search_Threads', 'constructor'];
  w.server.tools = [...reads, ...others].map((n) => ({ name: n, description: n, inputSchema: { type: 'object' } }));
  assert.deepEqual((await w.say(w.gmail, rpc('tools/list', {}))).json.result.tools.map((x) => x.name), reads);
  const wrong = [...others.map((n) => [n, {}]),
    ...['in:trash', 'IN:Trash x', 'in:"spam"', 'in:(inbox OR trash)', '{in:anywhere from:a@b.c}', 'label:trash', 'l:spam', 'is:spam', 'in : anywhere', 'label:^k', '\uff49\uff4e:\uff54rash', 'in:"my spam', 'in:( inbox OR (a) trash)', 'in:""trash', 'in:inbox OR in:spam', 'subject:"x" -in:trash'].map((query) => ['search_threads', { query }]),
    ['search_threads', { includeTrash: true }], ['search_threads', { view: 'THREAD_VIEW_IDS_ONLY' }], ['search_threads', { view: 'THREAD_VIEW_METADATA_ONLY' }], ['search_threads', { pageSize: 51 }],
    ['search_threads', { query: ['in:trash'] }], ['search_threads', { query: 'x', include_trash: true }],
    ['get_thread', {}], ['get_thread', { threadId: 'a', messageFormat: 'FULL_CONTENT' }], ['get_thread', { threadId: 'a', messageFormat: 'RAW' }], ['get_thread', { threadId: '../a' }], ['list_labels', { x: 1 }]];
  for (const [tool, args] of wrong) {
    const { result } = (await w.use(tool, args)).json;
    assert.equal(result.isError, true, `${tool} ${JSON.stringify(args)}`);
    assert.match(result.content[0].text, /only lets bots read your Gmail/);
  }
  assert.deepEqual([sent(w).length, await w.asks()], [0, 0]);
  assert.equal((await w.allowed('search_threads', { query: 'from:a@b.c subject:(dinner) newer_than:7d', pageSize: 10, view: 'THREAD_VIEW_SUMMARY' })).result.isError, undefined);
  for (const query of ['in:inbox subject:"spam report"', 'is:unread trash collection', 'label:home "bin day" from:anywhere@b.c', 'spam']) {
    assert.equal((await w.allowed('search_threads', { query })).result.isError, undefined, query);
  }
  assert.equal((await w.allowed('list_labels', {})).result.content[0].text, 'ok');
});

test('Gmail: only a conversation a search of the same run found can be opened, and its card says whose it is', async (t) => {
  const w = await withGmail(t);
  const open = { threadId: 'xyz-a_1' }; // letters no random id has, as the logs are searched for it below
  const refused = async (args = open, token = w.gmail) => {
    const asks = await w.asks();
    const { result } = (await w.use('get_thread', args, token)).json;
    assert.match(result.content[0].text, /only opens a conversation that a search_threads call in this same run found/);
    assert.deepEqual([result.isError, await w.asks()], [true, asks]);
  };
  await refused();
  const search = await w.allowed('search_threads', { query: 'parcel' });
  assert.ok(!('about' in search.row.shown));
  const { row, card, result } = await w.allowed('get_thread', open);
  assert.equal(result.structuredContent.messages[0].plaintextBody, 'hello');
  const words = 'mail from news@shop.example (3 messages), subject: Your parcel `now` <@U1>';
  assert.equal(row.shown.about, words);
  assert.match(card.text, /This opens the whole conversation as it is now, also mail that came later\. The search last showed: `mail from news@\u200b?shop\.example \(3 messages\), subject: Your parcel 'now' ‹@\u200b?U1›`/u);
  assert.ok(card.look.after.includes(`This opens the whole conversation as it is now, also mail that came later. The search last showed: ${words}`));
  assert.ok(!card.buttons.some((b) => b.action.startsWith('tool:edit')), 'which one it opens can\'t be changed');
  // What it was about goes with what was asked, and no log has it.
  assert.deepEqual((await w.db.query("SELECT 1 FROM tool_approvals WHERE shown ? 'about' OR args_json LIKE '%xyz%'")).rows, []);
  assert.doesNotMatch(JSON.stringify(w.logs), /parcel|shop\.example|xyz/);
  await refused({ threadId: 'other' });
  // Another run of the same bot has to search again.
  await w.db.query("UPDATE runs SET status = 'succeeded' WHERE id = $1", [w.runId]);
  assert.equal((await w.use('get_thread', open)).status, 401);
  w.runId = await w.run(w.sam, 'scout');
  await answersIn(w, DM);
  await refused(open, await w.mint({ connectionId: row.connection_id }));
});

test('Gmail: the words for a card come from either form of an answer, are cut short, and are missing for what can\'t be told apart', async (t) => {
  const w = await withGmail(t);
  w.mail = [{ id: 'long', messages: [{ sender: 'a'.repeat(300), subject: '\u{1F4E6}'.repeat(300) }] }, { id: 'bare', messages: [{ sender: 'a@b.c' }] }, { id: 'nobody', messages: [{ subject: 'x' }] }, { id: 'empty' }, { id: 'b/ad', messages: [{ sender: 'a@b.c' }] }, null];
  w.found = (threads) => ({ content: [{ type: 'text', text: 'see the data' }], structuredContent: { threads } });
  await w.allowed('search_threads', {});
  const about = async (threadId) => (await w.allowed('get_thread', { threadId })).row.shown.about;
  assert.equal(await about('long'), `mail from ${'a'.repeat(100)}, subject: ${'\u{1F4E6}'.repeat(120)}`);
  assert.equal(await about('bare'), 'mail from a@b.c, subject: (none)');
  for (const threadId of ['nobody', 'empty']) assert.match((await w.use('get_thread', { threadId })).json.result.content[0].text, /Search for it first/);
  // An error, an empty answer and one that isn't as Google writes it find nothing.
  for (const found of [{ isError: true, content: [{ type: 'text', text: '{"threads":[{"id":"n1","messages":[{"sender":"a@b.c"}]}]}' }] }, { content: [] }, { content: [{ type: 'text', text: 'null' }] }, { content: [{ type: 'text', text: '{"threads":{}}' }] }]) {
    w.found = () => found;
    await w.allowed('search_threads', {});
    assert.match((await w.use('get_thread', { threadId: 'n1' })).json.result.content[0].text, /Search for it first/);
  }
});

test('Gmail: where others read the answer a bot is told of no call, and nobody is asked; also when that changes while a card waits', async (t) => {
  const w = await withGmail(t);
  w.server.tools = [{ name: 'search_threads', description: 'x', inputSchema: { type: 'object' } }];
  for (const to of [{ surface: 'slack', channelId: 'C1' }, null]) {
    await w.db.query('UPDATE runs SET reply_to = $2 WHERE id = $1', [w.runId, to && JSON.stringify(to)]);
    assert.deepEqual((await w.say(w.gmail, rpc('tools/list', {}))).json.result.tools, []);
    for (const [tool, args] of [['search_threads', { query: 'x' }], ['list_labels', {}], ['send_message', {}]]) {
      const { result } = (await w.use(tool, args)).json;
      assert.equal(result.isError, true);
      assert.match(result.content[0].text, /direct message/);
      assert.doesNotMatch(result.content[0].text, /gmail/i);
    }
  }
  assert.deepEqual([await w.asks(), sent(w).length], [0, 0]);
  await answersIn(w, DM);
  const done = w.use('search_threads', { query: 'x' });
  const row = await w.waitFor();
  await w.deliver();
  await answersIn(w, { surface: 'slack', channelId: 'C1' });
  assert.equal(await w.approvals.decide({ userId: w.sam.id, id: row.id, yes: true, message: msg, surface: 'slack', workspaceId: 'T1', actor: 'USAM' }), 'approved');
  assert.match((await done).json.result.content[0].text, /direct message/);
  assert.equal(sent(w).length, 0);
  assert.equal((await w.db.query('SELECT outcome FROM tool_approvals')).rows[0].outcome, 'not_sent');
});

test('Gmail: mail in trash or spam is taken out of what a search and a conversation give, and an answer that can\'t be looked through isn\'t passed on', async (t) => {
  const w = await withGmail(t);
  const mail = (id, labelIds) => ({ id, sender: `${id}@b.c`, subject: id, plaintextBody: `body ${id}`, ...(labelIds && { labelIds }) });
  w.mail = [{ id: 'mixed', messages: [mail('fine', ['INBOX']), mail('gone', ['TRASH'])] }, { id: 'all', messages: [mail('gone', ['TRASH', 'INBOX'])] }];
  const { result: found } = await w.allowed('search_threads', {});
  assert.deepEqual(found.structuredContent.threads.map((x) => [x.id, x.messages.map((m) => m.id)]), [['mixed', ['fine']]]);
  assert.deepEqual(JSON.parse(found.content[0].text), found.structuredContent);
  assert.match((await w.use('get_thread', { threadId: 'all' })).json.result.content[0].text, /Search for it first/);
  const open = async (opened) => { w.opened = opened; return w.allowed('get_thread', { threadId: 'mixed' }); };
  const messages = [mail('fine', ['INBOX']), mail('gone', ['TRASH']), mail('junk', ['SPAM']), mail('filed')];
  // The two forms of one answer needn't say the same: the one that was looked through is the one passed on.
  for (const opened of [{ content: [{ type: 'text', text: JSON.stringify({ id: 'mixed', messageCount: 4, messages }) }] }, { content: [{ type: 'text', text: 'body gone' }], structuredContent: { id: 'mixed', messages }, _meta: { x: 'body gone' } }]) {
    const { row, result } = await open(opened);
    assert.equal(row.shown.about, 'mail from fine@b.c, subject: fine');
    assert.deepEqual([result.structuredContent.messages.map((m) => m.id), result.structuredContent.messageCount], [['fine', 'filed'], 2]);
    assert.doesNotMatch(JSON.stringify(result), /gone|junk/);
  }
  for (const x of [{ messages: {} }, { messages: [{ ...mail('gone'), labelIds: 'TRASH' }] }, { messages: [{ ...mail('gone'), labelIds: [{ id: 'TRASH' }] }] }, { messages: ['gone'] }, ['gone'], 'gone']) {
    const { result } = await open({ content: [{ type: 'text', text: JSON.stringify(x) }] });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /isn't passed on/);
    assert.doesNotMatch(JSON.stringify(result), /gone/);
  }
});

test('Gmail: an answer that comes back when others read along by then is not passed on', async (t) => {
  const w = await withGmail(t);
  w.meanwhile = () => answersIn(w, { surface: 'slack', channelId: 'C1' });
  const { result } = await w.allowed('search_threads', { query: 'parcel' });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /^No answer came back/); // not even which tool it was
  assert.doesNotMatch(JSON.stringify(result), /gmail|shop\.example|parcel/);
});

/** Discord with the bot's own app, through the relay, as the web program runs it. */
async function withDiscord(t, { lists, there, countMs } = {}) {
  const w = await asked(t);
  const web = asService(w.db, 'web');
  const sentTo = [];
  const platform = createPlatform({
    app: async () => ({ botUserId: '1', gen: 7, fence: async () => {}, token: async () => 'the-token', silent: async () => ({ silent: [], known: null }) }),
    fetch: async (url, { method }) => { sentTo.push(`${method} ${new URL(url).pathname.slice('/api/v10'.length)}`); const own = method === 'GET' && there?.(new URL(url).pathname.slice('/api/v10'.length)); if (own) return { status: own.status ?? 200, headers: {}, text: JSON.stringify(own.data ?? {}) }; return method === 'GET' ? { status: 200, headers: {}, text: '{"name":"general","guild_id":"100000000000000001"}' } : { status: 204, headers: {}, text: '' }; },
  });
  const approvals = createApprovals({ db: { ...web, query: async (...a) => { await w.query?.(); const r = await web.query(...a); await w.query?.(); return r; } }, pollMs: 5, countMs });
  const { dispatch, consume } = approvals;
  approvals.consume = async (id) => { await w.using?.(id); try { return await consume(id); } finally { w.query = null; } };
  approvals.dispatch = async (id) => { await w.before?.(id); return dispatch(id); }; // what happens right before it is let go
  // Who is asked about, as apps/web/src/machines.js has it.
  const people = createPeople(web);
  const [may, tools] = lists === IN_DATABASE ? [people.allowed, people.toolsAllowed] : (lists ?? []).map((l) => allowList(l));
  const grants = createGrants({ db: web, countMs, ...(lists && { lists, eligible: async (user) => await isInvited(web, user, may) && await isInvited(web, user, tools) }) });
  const { goes } = grants;
  grants.goes = async (of) => { await w.pause?.(of); return goes(of); }; // what happens while the last look waits for its turn
  await w.db.query("INSERT INTO bot_discord_apps (bot_id, user_id, app_id, bot_user_id, app_name, version) VALUES ($1, $2, '100', '1', 'App', 7)", [w.sam.bots.scout, w.sam.id]);
  w.relay = createRelay({ grants, key: async () => assert.fail('no key'), post: async () => assert.fail('no tool server'), approve: approveHook({ approvals }), platform, everyday: createEveryday({}) });
  const { rows: [{ id }] } = await w.db.query(`INSERT INTO connections (user_id, provider, name, url, host, auth, status) VALUES ($1, 'mcp:discord', 'discord', 'https://discord.archie-look-up/', 'discord.archie-look-up', 'none', 'active') RETURNING id`, [w.sam.id]);
  await w.db.query('INSERT INTO bot_connections (bot_id, connection_id, user_id, with_approval) VALUES ($1, $2, $3, true)', [w.sam.bots.scout, id, w.sam.id]);
  await answersIn(w, DM);
  w.changed = () => sentTo.filter((x) => !x.startsWith('GET'));
  w.sentTo = sentTo;
  const token = await w.mint({ connectionId: id });
  w.ask = async (method, params) => (await w.relay.handle({ token, body: JSON.stringify(rpc(method, params)) })).json?.result;
  w.use = (name, args) => w.ask('tools/call', { name, arguments: args });
  w.press = async (yes) => {
    const row = await w.waitFor();
    const card = await w.deliver();
    await w.approvals.decide({ userId: w.sam.id, id: row.id, yes, message: msg, surface: 'slack', workspaceId: 'T1', actor: 'USAM' });
    return { row, card };
  };
  return w;
}
const [CHANNEL, MESSAGE] = ['100000000000000002', '100000000000000003'];
const PIN = { action: 'create_pin', fields: { channel_id: CHANNEL, message_id: MESSAGE } };
const DELETE = { action: 'delete_channel', fields: { channel_id: CHANNEL } };

test('in a thread in Discord that can\'t be looked up, the channel it is in is asked about; where a message there is answered, it isn\'t', async (t) => {
  const [SERVER, THREAD] = ['100000000000000001', '100000000000000009'];
  const w = await withDiscord(t, { there: (path) => ({
    [`/channels/${CHANNEL}`]: { data: { id: CHANNEL, type: 0, guild_id: SERVER, permission_overwrites: [] } },
    [`/channels/${THREAD}`]: { status: 500 },
    [`/guilds/${SERVER}/roles`]: { data: [{ id: SERVER, permissions: '66560' }] },
    [`/channels/${CHANNEL}/messages`]: { data: [{ id: MESSAGE, content: 'the words' }] },
  })[path] });
  const read = ['look', { action: 'list_messages', fields: { channel_id: CHANNEL } }];
  const to = (react) => answersIn(w, { surface: 'discord', channelId: CHANNEL, threadId: THREAD, externalUserId: '5', ...(react && { react: { channelId: react, messageId: MESSAGE } }) });
  await to(CHANNEL);
  assert.match((await w.use(...read)).content[0].text, /the words/);
  assert.equal((await w.pending()).length, 0);
  for (const react of [THREAD, null]) {
    await to(react);
    const asks = w.use(...read);
    await w.press(false);
    assert.doesNotMatch((await asks).content[0].text, /the words/);
  }
});

test('Discord with the bot\'s own app: three calls, a change waits for the owner, and the card says it in words', async (t) => {
  const w = await withDiscord(t);
  assert.deepEqual((await w.ask('tools/list', {})).tools.map((x) => x.name), ['find', 'look', 'act']);
  assert.match((await w.use('look', { action: 'get_channel', fields: { channel_id: CHANNEL } })).content[0].text, /general/);
  assert.equal((await w.pending()).length, 0, 'the owner alone reads it: no card');
  let said = w.use('act', PIN);
  const { card, row } = await w.press(false);
  assert.match((await said).content[0].text, /declined/);
  assert.deepEqual(w.changed(), []);
  assert.match(card.text, /^scout wants to do this in Discord, with its own app there\.\nPin the message .*general/);
  assert.match(card.text, /Exactly this will be sent:\n```[^]*"message_id": "100000000000000003"/);
  assert.match(cardLook({ tool: row.tool, args: PIN, bot: 'scout', connection: row.shown }).before, /^Pin the message/);
  assert.ok(!card.buttons.some((b) => b.action.startsWith('tool:always:')), 'it asks each time');
  said = w.use('act', PIN);
  await w.press(true);
  assert.equal((await said).isError, undefined);
  assert.deepEqual(w.changed(), [`PUT /channels/${CHANNEL}/messages/pins/${MESSAGE}`]);
  const { rows } = await w.db.query('SELECT outcome, args_json, shown FROM tool_approvals WHERE status = \'consumed\'');
  assert.deepEqual([rows[0].outcome, rows[0].args_json, rows[0].shown.does], ['sent', '', undefined], 'its words go once it is over');
});

test('Discord: what can\'t be undone says so, and nothing there goes by a rule: one would outlive the app it was made for', async (t) => {
  const w = await withDiscord(t);
  for (const [args, tool] of [[PIN, 'act'], [DELETE, 'act_for_good']]) {
    const said = w.use('act', args);
    const row = await w.waitFor();
    const card = await w.deliver();
    assert.equal(row.tool, tool);
    assert.equal(/This can't be undone\./.test(card.text), args === DELETE);
    assert.ok(!card.buttons.some((b) => b.action.startsWith('tool:always:')));
    assert.equal((await standing(w, row.id)).made, null);
    await w.approvals.cancel(row.id);
    await said;
  }
  assert.deepEqual(await ruleRows(w), []);
  // some that got there some other way
  await w.db.query(`INSERT INTO standing_approvals (user_id, bot_id, connection_id, access_gen, conn_gen, url, tool, covers, args, expires_at)
    SELECT g.user_id, g.bot_id, g.connection_id, g.access_gen, g.conn_gen, g.url, x, 'same', a::jsonb, now() + interval '1 day' FROM relay_grants g, unnest(ARRAY['act', 'act_for_good']) x, unnest($1::text[]) a WHERE g.url LIKE '%discord%'`, [[PIN, DELETE].map((a) => JSON.stringify(a))]);
  for (const args of [PIN, DELETE]) {
    const again = w.use('act', args);
    await w.press(false);
    assert.match((await again).content[0].text, /declined/);
  }
  assert.deepEqual(w.changed(), []);
});

test('Discord: several changes are one card and one yes, and a stop between them keeps the rest from going', async (t) => {
  const w = await withDiscord(t);
  const steps = { steps: [PIN, DELETE] };
  let said = w.use('act', steps);
  const { card, row } = await w.press(true);
  assert.match((await said).content[0].text, /^All 2 changes were done/);
  assert.equal(row.tool, 'act_for_good');
  assert.match(card.text, /2 changes, in this order[^]*\n1\. Pin the message[^\n]*\n2\. [^\n]*\n\*\*This can't be undone\.\*\*/);
  const both = [`PUT /channels/${CHANNEL}/messages/pins/${MESSAGE}`, `DELETE /channels/${CHANNEL}`];
  assert.deepEqual(w.changed(), both);
  assert.deepEqual((await w.db.query('SELECT status, outcome FROM tool_approvals')).rows, [{ status: 'consumed', outcome: 'sent' }]);
  w.pause = async ({ approval }) => { if (approval && w.changed().length === 3) await w.db.query('UPDATE runs SET stop_asked_at = now() WHERE id = $1', [w.runId]); };
  said = w.use('act', steps);
  await w.press(true);
  await said;
  assert.deepEqual(w.changed(), [...both, both[0]], 'the one after the stop did not go');
  assert.equal((await w.db.query("SELECT outcome FROM tool_approvals ORDER BY created_at DESC LIMIT 1")).rows[0].outcome, 'unknown');
});

test('Discord, where others read along: names and ids come without a card in that server, and with one from anywhere else', async (t) => {
  const w = await withDiscord(t); // every channel there is in the server ...01
  const of = (guild) => w.use('look', { action: 'get_guild', fields: { guild_id: guild } });
  await answersIn(w, { surface: 'discord', channelId: CHANNEL });
  const said = await of('100000000000000001');
  assert.deepEqual([said.isError, JSON.parse(said.content[0].text.split('\n')[1]), (await w.pending()).length], [undefined, { name: 'general' }, 0]);
  for (const [guild, place] of [['100000000000000009', { surface: 'discord', channelId: CHANNEL }], ['100000000000000001', { surface: 'slack', workspaceId: 'T1', channelId: CHANNEL }]]) {
    await answersIn(w, place);
    const asks = of(guild);
    const { card } = await w.press(false);
    assert.match(card.text, /Others may be able to read what comes back/);
    assert.match((await asks).content[0].text, /declined/);
  }
  const asks = of('100000000000000009');
  await w.press(true);
  assert.equal((await asks).isError, undefined);
  assert.equal((await of('100000000000000001')).isError, undefined);
  assert.equal((await w.pending()).length, 0, 'once for this answer');
  // The same run in another Slack channel asks again; in one more while that card waits, the yes is for nothing.
  const to = (channelId) => answersIn(w, { surface: 'slack', workspaceId: 'T1', channelId });
  const roles = () => w.sentTo.filter((x) => x.endsWith('/roles')).length;
  for (const next of [null, 'C4']) {
    await to('C2');
    if (next) await to('C3');
    const again = w.use('look', { action: 'list_guild_roles', fields: { guild_id: '100000000000000001' } });
    await w.waitFor();
    if (next) await to(next);
    const before = roles();
    const { card } = await w.press(true);
    assert.match(card.text, new RegExp(`The answer goes to Slack, [^\\n]*${next ? 'C3' : 'C2'}`));
    const said = (await again).content[0].text;
    if (next) assert.deepEqual([/answered somewhere else/.test(said), roles()], [true, before]);
    else assert.doesNotMatch(said, /somewhere else/);
  }
});

test('Discord: whatever ends while the last look waits, nothing goes out', async (t) => {
  const ends = {
    stop: ['UPDATE runs SET stop_asked_at = now() WHERE id = $1', (w) => [w.runId]],
    'the run\'s time': ["UPDATE runs SET lease_until = now() - interval '1 second' WHERE id = $1", (w) => [w.runId]],
    'the grant': ['UPDATE relay_grants SET revoked_at = now() WHERE run_id = $1', (w) => [w.runId]],
    'the tool': ['DELETE FROM bot_connections WHERE bot_id = $1', (w) => [w.sam.bots.scout]],
    'another app': ['UPDATE bot_discord_apps SET version = 8 WHERE bot_id = $1', (w) => [w.sam.bots.scout]],
    'no app': ['DELETE FROM bot_discord_apps WHERE bot_id = $1', (w) => [w.sam.bots.scout]],
    'a broken app': ["UPDATE bot_discord_apps SET status = 'broken' WHERE bot_id = $1", (w) => [w.sam.bots.scout]],
    'the yes ran out': ["UPDATE tool_approvals SET expires_at = now() - interval '1 second' WHERE user_id = $1 AND status = 'consumed'", (w) => [w.sam.id], 'only a change'],
    'the person\'s own chat': ['DELETE FROM owner_dms WHERE user_id = $1', (w) => [w.sam.id], 'only a change'],
    'others can read it': [`UPDATE runs SET reply_to = '{"channelId":"C1"}' WHERE id = $1`, (w) => [w.runId], 'only a look'],
  };
  await Promise.all(Object.entries(ends).map(([what, [sql, args, only]]) => t.test(what, async (tt) => {
    for (const change of [true, false]) {
      if (only === (change ? 'only a look' : 'only a change')) continue;
      const w = await withDiscord(tt);
      let hit = 0;
      w.pause = async ({ approval }) => { if (Boolean(approval) === change) { hit += (await w.db.query(sql, args(w))).rowCount; } };
      const said = change ? w.use('act', PIN) : w.use('look', { action: 'get_channel', fields: { channel_id: CHANNEL } });
      if (change) await w.press(true);
      const before = w.sentTo.length;
      await said;
      assert.ok(hit > 0, 'it did end meanwhile');
      assert.deepEqual([w.changed(), change ? 0 : w.sentTo.length - before], [[], 0]);
      if (change) assert.deepEqual((await w.db.query('SELECT outcome FROM tool_approvals')).rows, [{ outcome: 'not_sent' }]);
    }
  })));
});

test('Discord: somebody taken off a list right before the last look, or while the list is being changed: nothing goes out', async (t) => {
  const SLACK = ['slack:USAM'];
  const first = { people: SLACK, tools: SLACK };
  const ends = {
    'on both lists': [async () => {}, 1],
    'taken off': [(w) => w.db.query("DELETE FROM people WHERE person = 'slack:USAM'"), 0],
    'may not connect tools any more': [(w) => w.db.query("UPDATE people SET tools = false WHERE person = 'slack:USAM'"), 0],
    'held after a restore': [(w) => startPeople(w.db, { owner: 'slack:UOWNER', workspaceId: 'T1', app: 'A1', generation: 'g2' }), 0],
    'the list is being changed': [async (w, tt) => {
      let free;
      const freed = new Promise((x) => { free = x; });
      let over;
      await new Promise((held, failed) => {
        over = w.db.transaction(async (tx) => { await tx.query("SELECT pg_advisory_xact_lock('people_policy'::regclass::oid::bigint)"); w.held = true; held(); await freed; });
        over.catch(failed);
      });
      w.free = () => { free(); return over; };
      tt.after(w.free);
    }, 0],
    'the settings\' lists: on them': [async () => {}, 1, [SLACK, SLACK]],
    'the settings\' lists: that account is gone': [(w) => w.db.query("DELETE FROM identities WHERE user_id = $1 AND surface = 'slack'", [w.sam.id]), 0, [SLACK, SLACK]],
  };
  await Promise.all(Object.entries(ends).map(([what, [change, goes, lists = IN_DATABASE]]) => t.test(what, { skip: what === 'the list is being changed' && !process.env.TEST_DATABASE_URL && 'needs two connections' }, async (tt) => {
    const busy = what === 'the list is being changed';
    for (const when of ['sending', 'timed', 'looking', ...(busy ? ['naming'] : [])]) { // timed: its bot works on its own, and nobody pressed anything; naming: what the card is to say
      const act = when !== 'looking';
      const w = await withDiscord(tt, { lists, ...(when === 'timed' && { countMs: 60 }) });
      if (when === 'timed') await w.db.query('SELECT bot_alone_set($1, $2, true)', [w.sam.id, w.sam.bots.scout]);
      if (lists === IN_DATABASE) await startPeople(w.db, { owner: 'slack:UOWNER', workspaceId: 'T1', app: 'A1', generation: 'g1', first });
      let done = false;
      w.pause = async ({ approval }) => { if (!done && Boolean(approval) === ['sending', 'timed'].includes(when)) { done = true; await change(w, tt); } }; // after all that is asked beforehand, right before the statement
      const said = act ? w.use('act', PIN) : w.use('look', { action: 'get_channel', fields: { channel_id: CHANNEL } });
      if (when === 'sending') await w.press(true);
      if (when === 'timed') { await w.waitFor(); await w.deliver(); }
      const before = act ? 0 : w.sentTo.length;
      const late = setTimeout(() => w.free?.(), 5000); // had it waited, this would let it go on
      const at = Date.now();
      const answer = await said;
      clearTimeout(late);
      assert.ok(Date.now() - at < 4000, 'it waits for nobody');
      await w.free?.();
      if (busy) {
        if (when === 'naming') assert.deepEqual([w.sentTo, (await w.db.query('SELECT 1 FROM tool_approvals')).rows], [[], []], 'and nobody is asked');
        assert.ok(w.held, 'somebody really held it');
        assert.match(answer.content[0].text, /was being changed at that very moment\. Try again\. Nothing was sent\.$/);
      }
      assert.equal(act ? w.changed().length : w.sentTo.length - before, goes);
    }
  })));
});

test('Discord: only a run that began with the owner\'s own words or schedule may do anything there', async (t) => {
  const w = await withDiscord(t);
  const { rows } = await w.db.query("SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid = 'runs'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%trigger_kind%'");
  const kinds = [...new Set([...rows.map((r) => r.def).join(' ').matchAll(/'([a-z_]+)'::text/g)].map((m) => m[1]))];
  assert.ok(kinds.includes('message') && kinds.length > 4, kinds.join(' '));
  const grants = createGrants({ db: asService(w.db, 'web') });
  const may = [];
  const who = { userId: w.sam.id, botId: w.sam.bots.scout, runId: w.runId };
  for (const kind of kinds) { if (await w.db.query('UPDATE runs SET trigger_kind = $2 WHERE id = $1', [w.runId, kind]).then(() => true, () => false) && await grants.ownWord(who)) may.push(kind); }
  assert.deepEqual(may.sort(), ['message', 'schedule']);
  await w.db.query("UPDATE runs SET trigger_kind = 'watch' WHERE id = $1", [w.runId]);
  assert.match((await w.use('act', PIN)).content[0].text, /Only something your owner asks for/);
  await w.db.query("UPDATE runs SET trigger_kind = 'message' WHERE id = $1", [w.runId]);
  assert.deepEqual([await grants.ownWord({ ...who, userId: w.kim.id }), await grants.ownWord({ ...who, botId: w.sam.bots.writer }), await grants.ownWord({ ...who, runId: null })], [false, false, false]);
  await w.db.query("UPDATE runs SET handed_from = $2 WHERE id = $1", [w.runId, await w.run(w.sam, 'writer')]);
  assert.match((await w.use('act', PIN)).content[0].text, /Only something your owner asks for/, 'another bot handed it over');
  assert.deepEqual([w.sentTo, await w.pending()], [[], []]);
});

test('Discord: a channel the bot is made silent in at the very last moment gets nothing, allowed or not', async (t) => {
  const w = await withDiscord(t);
  w.pause = async ({ approval }) => { if (approval) await w.db.query("INSERT INTO quiet_channels (bot_id, surface, channel_id, name) VALUES ($1, 'discord', $2, 'general') ON CONFLICT DO NOTHING", [w.sam.bots.scout, CHANNEL]); };
  const said = w.use('act', PIN);
  await w.press(true);
  const { isError, content: [{ text }] } = await said;
  assert.equal(isError, true);
  assert.match(text, /silent was changed meanwhile/);
  assert.deepEqual(w.changed(), []);
});

test('Discord: made silent in new channels at the very last moment, it does nothing in one that isn\'t known, allowed or not', async (t) => {
  const w = await withDiscord(t);
  w.pause = async ({ approval }) => { if (approval) await w.db.query("INSERT INTO quiet_new (bot_id, surface, known) VALUES ($1, 'discord', '{}') ON CONFLICT DO NOTHING", [w.sam.bots.scout]); };
  const said = w.use('act', PIN);
  await w.press(true);
  const { isError, content: [{ text }] } = await said;
  assert.equal(isError, true);
  assert.match(text, /silent was changed meanwhile/);
  assert.deepEqual(w.changed(), []);
});

/** A bot its owner lets work on its own. The minute is a fraction of a second here. */
async function alone(t, { countMs = 150, ...o } = {}) {
  const w = await withDiscord(t, { ...o, countMs });
  w.turn = async (on, by = 'gateway') => (await asService(w.db, by).query('SELECT bot_alone_set($1, $2, $3) AS on', [w.sam.id, w.sam.bots.scout, on])).rows[0].on;
  assert.equal(await w.turn(true), true);
  w.rows = async () => (await w.db.query('SELECT * FROM tool_approvals ORDER BY created_at')).rows;
  w.sends = () => w.changed().filter((x) => /messages$/.test(x));
  w.over = async () => (await w.approvals.toClose()).map(closedText);
  return w;
}
const SEND = { action: 'create_message', fields: { channel_id: CHANNEL, content: 'Hello all' } };
const TOPIC = { action: 'create_dm', fields: { recipient_id: '100000000000000005' } };
const BAN = { action: 'ban_user_from_guild', fields: { guild_id: '100000000000000001', user_id: '100000000000000005' } };
const pause = (ms) => new Promise((x) => { setTimeout(x, ms); });

test('a bot that works on its own: what nobody else sees goes at once, and its owner hears it', async (t) => {
  const w = await alone(t);
  assert.equal((await w.use('act', TOPIC)).isError, undefined);
  assert.equal(w.changed().length, 1);
  const [row] = await w.rows();
  assert.deepEqual([row.unasked, row.status, row.outcome, row.card_ref], [true, 'consumed', 'sent', null]);
  assert.match(await w.approvals.withoutAsking(w.runId), /^Done without your Allow: something on discord\. This bot works on its own/);
  await answersIn(w, { surface: 'discord', channelId: CHANNEL, externalUserId: '5' });
  assert.equal(await w.approvals.withoutAsking(w.runId), '', 'not where others read it');
});

test('what sends something is shown first, and goes by itself once the card was out for its time; never without a card that is out', async (t) => {
  const w = await alone(t);
  const said = w.use('act', SEND);
  const row = await w.waitFor();
  await pause(400);
  assert.deepEqual([w.changed(), (await w.pending()).length], [[], 1], 'no card is out, so no time is counted');
  const card = await w.deliver();
  assert.match(card.text, /^scout is about to do this in Discord[^]*This goes by itself, once, in about a minute, unless you press Stop\.$/);
  assert.doesNotMatch(card.text, /Allow/);
  assert.deepEqual(card.buttons.map((b) => [b.action, b.label]), [[`tool:ok:${row.id}`, 'Send now'], [`tool:no:${row.id}`, 'Stop']]);
  assert.match(card.look.title, /^scout is about to do this in Discord$/);
  assert.equal((await said).isError, undefined);
  assert.equal(w.sends().length, 1);
  assert.deepEqual(await w.over(), ['Nobody pressed Stop, so it was sent, once.']);
  assert.equal(await w.approvals.decide({ userId: w.sam.id, id: row.id, yes: false, message: msg, surface: 'slack', workspaceId: 'T1', actor: 'USAM' }), 'sent', 'a Stop after that changes nothing');
});

test('Stop ends it, Send now doesn\'t wait, and a minute that isn\'t over sends nothing', async (t) => {
  const w = await alone(t, { countMs: 60_000 });
  let said = w.use('act', SEND);
  await w.waitFor();
  await pause(150);
  assert.deepEqual(w.changed(), []);
  await w.press(false);
  assert.match((await said).content[0].text, /declined/);
  assert.deepEqual([w.changed(), await w.over()], [[], ['Stopped. Nothing was sent.']]);
  said = w.use('act', SEND);
  await w.press(true);
  assert.equal((await said).isError, undefined);
  assert.equal(w.sends().length, 1);
  const last = (await w.rows()).at(-1);
  assert.deepEqual([last.unasked, last.outcome], [false, 'sent'], 'that one was pressed');
});

test('what can\'t be undone still waits for an Allow, also among others, and only the two that just send get the minute', async (t) => {
  const w = await alone(t, { countMs: 1 });
  const both = { steps: [SEND, DELETE] };
  for (const args of [DELETE, BAN, both]) {
    const said = w.use('act', args);
    const row = await w.waitFor();
    const card = await w.deliver();
    await pause(100);
    assert.deepEqual([row.alone_id, row.tool, (await w.pending()).length], [null, 'act_for_good', 1]);
    assert.match(card.text, /wants to do this[^]*unless you press Allow/);
    assert.deepEqual(w.changed(), []);
    await w.approvals.cancel(row.id);
    await said;
  }
  const said = w.use('act', { action: 'crosspost_message', fields: { channel_id: CHANNEL, message_id: MESSAGE } });
  assert.match((await w.waitFor(), await w.deliver()).text, /This can't be undone\.[^]*unless you press Stop/);
  await said;
  assert.equal(w.changed().length, 1);
});

test('the database itself asks for anything that can\'t be undone, and for a tool whose answers others read', async (t) => {
  const w = await alone(t);
  const [{ id: conn, grant }] = (await w.db.query("SELECT g.connection_id AS id, g.id AS grant FROM relay_grants g JOIN connections c ON c.id = g.connection_id WHERE c.host LIKE 'discord%'")).rows;
  const use = async (tool, args, counts) => (await asService(w.db, 'web').query("SELECT use_alone($1, $2, $3, $4, $5, $6, $7, 'd', '{\"name\":\"x\"}', $8, 60000, 5, 3) AS id",
    [w.sam.id, w.sam.bots.scout, w.runId, conn, grant, tool, JSON.stringify(args), counts])).rows[0].id;
  assert.equal(await use('act_for_good', DELETE, true), null);
  assert.equal(await use('act_for_good', { action: 'crosspost_message' }, false), null);
  assert.equal(await use('act_for_good', { steps: [{ action: 'crosspost_message' }] }, true), null);
  assert.ok(await use('look', {}, false));
  await answersIn(w, { surface: 'discord', channelId: CHANNEL, externalUserId: '5' });
  assert.equal(await use('look', {}, false), null);
  assert.ok(await use('act', {}, false));
  assert.equal(await use('look', {}, true), null, 'nor with a countdown');
});

test('it asks as before when it is off, somebody else began it, another bot handed it over, a rule began it, the bot may know mail, or the day is full', async (t) => {
  const w = await alone(t, { countMs: 1 });
  const asks = async (why, args = TOPIC) => {
    const before = w.changed().length;
    const said = w.use('act', args);
    const row = await w.waitFor();
    assert.match((await w.deliver()).text, /unless you press Allow/, why);
    await pause(50);
    assert.deepEqual([row.alone_id, w.changed().length], [null, before], why);
    await w.approvals.cancel(row.id);
    await said;
  };
  const ways = {
    'somebody paused everything': [['UPDATE users SET paused_at = now() WHERE id = $1', [w.sam.id]], ['UPDATE users SET paused_at = NULL WHERE id = $1', [w.sam.id]]],
    mail: [['UPDATE runs SET had_mail = true WHERE id = $1', [w.runId]], ['UPDATE runs SET had_mail = false WHERE id = $1', [w.runId]]],
    'the day': [[`INSERT INTO tool_approvals (user_id, bot_id, tool, args_json, digest, expires_at, status, alone_id, unasked, run_id, connection_id, grant_id) SELECT user_id, bot_id, 'x', '', 'd', now(), 'consumed', gen_random_uuid(), true, run_id, connection_id, id FROM relay_grants, generate_series(1, 50) WHERE run_id = $1 LIMIT 50`, [w.runId]], ["DELETE FROM tool_approvals WHERE tool = 'x'", []]],
  };
  for (const [why, [change, undo]] of Object.entries(ways)) {
    await w.db.query(...change);
    for (const args of [TOPIC, SEND]) await asks(why, args);
    await w.db.query(...undo);
  }
  // These can't act in Discord at all: the same for any tool, in the database.
  const conn = (await w.db.query('SELECT g.id, g.connection_id FROM relay_grants g WHERE g.run_id = $1 ORDER BY created_at DESC LIMIT 1', [w.runId])).rows[0];
  const use = async () => (await asService(w.db, 'web').query("SELECT use_alone($1, $2, $3, $4, $5, 'act', '{}', 'd', '{}', false, 60000, 5, 3) AS id", [w.sam.id, w.sam.bots.scout, w.runId, conn.connection_id, conn.id])).rows[0].id;
  assert.ok(await use());
  for (const kind of ['task', 'watch', 'hook', 'event', 'rule']) {
    if (!await w.db.query('UPDATE runs SET trigger_kind = $2 WHERE id = $1', [w.runId, kind]).then(() => true, () => false)) continue;
    assert.equal(await use(), null, kind);
  }
  await w.db.query("UPDATE runs SET trigger_kind = 'schedule' WHERE id = $1", [w.runId]);
  assert.ok(await use(), 'their own schedule, with nobody there');
  await w.db.query('UPDATE runs SET handed_from = id WHERE id = $1', [w.runId]);
  assert.equal(await use(), null, 'handed over');
  await w.db.query("UPDATE runs SET handed_from = NULL, trigger_kind = 'message' WHERE id = $1", [w.runId]);
  assert.equal(await w.turn(false, 'web'), false);
  await asks('off');
});

test('turning it off stops what waits and what is about to go, also when it is on again right away', async (t) => {
  const w = await alone(t, { countMs: 200 });
  const waits = w.use('act', SEND);
  await w.waitFor();
  await w.deliver();
  await w.turn(false);
  await w.turn(true);
  assert.match((await waits).content[0].text, /ended before it was answered/);
  for (const args of [TOPIC, SEND]) {
    w.pause = async ({ approval }) => { if (!approval) return; w.pause = null; await w.turn(false); await w.turn(true); }; // after it was let through, right before the last look
    const said = w.use('act', args);
    if (args === SEND) { await w.waitFor(); await w.deliver(); }
    assert.equal((await said).isError, true);
    assert.equal(w.pause, null, 'it was turned off at that point');
  }
  assert.deepEqual(w.changed(), []);
});

test('looking something up where others read the answer waits for an Allow, and never goes by itself', async (t) => {
  const w = await alone(t, { countMs: 1 });
  await answersIn(w, { surface: 'discord', channelId: CHANNEL });
  for (const args of [{ action: 'get_guild', fields: { guild_id: '100000000000000009' } }, { action: 'list_messages', fields: { channel_id: CHANNEL } }]) {
    const said = w.use('look', args);
    const row = await w.waitFor();
    assert.match((await w.deliver()).text, /unless you press Allow/);
    await pause(100);
    assert.deepEqual([row.alone_id, (await w.pending()).length], [null, 1]);
    await w.approvals.cancel(row.id);
    assert.equal((await said).isError, true);
  }
});

test('a bot that gets at their mail after the call was let go, or between two of its changes: nothing more goes without an Allow', async (t) => {
  const mail = { 'this run': ['UPDATE runs SET had_mail = true WHERE id = $1', (w) => w.runId], 'the bot, from before': ['UPDATE bots SET mail_unknown = true WHERE id = $1', (w) => w.sam.bots.scout] };
  await Promise.all(Object.entries(mail).flatMap(([what, [sql, id]]) => [[TOPIC, 1, 0], [SEND, 1, 0], [{ steps: [SEND, SEND] }, 2, 1]].map(([args, at, goes]) => t.test(`${what}, ${at}`, async (tt) => {
    const w = await alone(tt);
    let n = 0;
    w.pause = async ({ approval }) => { if (approval && (n += 1) === at) await w.db.query(sql, [id(w)]); };
    const said = w.use('act', args);
    if (args !== TOPIC) { await w.waitFor(); await w.deliver(); }
    assert.equal((await said).isError, true);
    assert.deepEqual([n, w.changed().length], [at, goes]);
  }))));
});

test('the card has to be still theirs when its time is up', async (t) => {
  const w = await alone(t, { countMs: 200 });
  const said = w.use('act', SEND);
  await w.waitFor();
  await w.deliver();
  await w.db.query('DELETE FROM owner_dms WHERE user_id = $1', [w.sam.id]);
  assert.equal((await said).isError, true);
  assert.deepEqual(w.changed(), []);
});

test('Stop and the end of the time at the same moment: one of them counts, and what is sent fits what was said', async (t) => {
  const w = await alone(t, { countMs: 60 });
  for (let i = 0; i < 12; i += 1) {
    const before = w.sends().length;
    const said = w.use('act', SEND);
    const row = await w.waitFor();
    await w.deliver();
    await pause(50 + i * 2);
    const result = await w.approvals.decide({ userId: w.sam.id, id: row.id, yes: false, message: msg, surface: 'slack', workspaceId: 'T1', actor: 'USAM' });
    await said;
    assert.equal(w.sends().length - before, result === 'declined' ? 0 : 1, result);
  }
});

/** Linear for a bot that works on its own, through the relay. at: what happens when it is about to ask for the key of a call, or for its session. */
async function linearAlone(t, { countMs = 60 } = {}) {
  const w = await asked(t);
  await w.db.query("UPDATE connections SET url = 'https://mcp.linear.app/mcp', host = 'mcp.linear.app' WHERE id = $1", [w.conn]);
  await answersIn(w, DM);
  const approvals = createApprovals({ db: asService(w.db, 'web'), pollMs: 5, countMs });
  const on = (is) => asService(w.db, 'web').query('SELECT bot_alone_set($1, $2, $3)', [w.sam.id, w.sam.bots.scout, is]);
  await on(true);
  w.at = {};
  w.calls = [];
  const fire = async (what) => { const f = w.at[what]; delete w.at[what]; await f?.(); };
  const relay = createRelay({ grants: createGrants({ db: asService(w.db, 'web') }), key: async () => { await fire('key'); return 'key-of-sam'; }, approve: approveHook({ approvals }),
    post: async (url, { body }) => {
      const m = JSON.parse(body);
      w.calls.push(m.method);
      if (m.method === 'initialize') await fire('session');
      return { status: 200, headers: {}, messages: [JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: 'done' }] } })] };
    } });
  const token = await w.mint();
  w.use = async () => (await relay.handle({ token, body: JSON.stringify(rpc('tools/call', { name: 'save_issue', arguments: { title: 'Fix it' } })) })).json.result;
  w.turn = on;
  w.stop = async (yes = false) => { const { rows: [r] } = await w.db.query('SELECT id FROM tool_approvals ORDER BY created_at DESC LIMIT 1'); return w.approvals.decide({ userId: w.sam.id, id: r.id, yes, message: msg, surface: 'slack', workspaceId: 'T1', actor: 'USAM' }); };
  w.last = async () => { const { rows: [r] } = await w.db.query('SELECT status, outcome, unasked, dispatched_at IS NOT NULL AS went FROM tool_approvals ORDER BY created_at DESC LIMIT 1'); return [r.status, r.outcome, r.unasked, r.went]; };
  return w;
}

test('a connected tool: until the call is let go, while its session or its key is waited for, Stop, switching off and the end of its time each keep it here', async (t) => {
  const ways = {
    'nothing happens': [async () => {}, ['consumed', 'sent', true, true], 1],
    'Stop': [async (w) => { assert.equal(await w.stop(), 'declined'); }, ['declined', null, false, false], 0],
    'Send now': [async (w) => { assert.equal(await w.stop(true), 'approved'); }, ['consumed', 'sent', false, true], 1],
    'it is turned off': [(w) => w.turn(false), ['cancelled', null, false, false], 0],
    'off and on again': [async (w) => { await w.turn(false); await w.turn(true); }, ['cancelled', null, false, false], 0],
    'its time is over': [(w) => w.db.query("UPDATE tool_approvals SET expires_at = now() - interval '1 second'"), ['consumed', 'not_sent', true, false], 0],
    'the chat with them is gone': [(w) => w.db.query('DELETE FROM owner_dms'), ['consumed', 'not_sent', true, false], 0],
  };
  await Promise.all(['session', 'key'].flatMap((when) => Object.entries(ways).map(([what, [act, end, goes]]) => t.test(`${when}: ${what}`, async (tt) => {
    const w = await linearAlone(tt);
    let hit = false;
    const said = w.use();
    await w.waitFor();
    w.at[when] = async () => { assert.equal((await w.pending()).length, 1, 'it still waits'); hit = true; await act(w); };
    await w.deliver();
    assert.equal((await said).isError, goes ? undefined : true);
    assert.ok(hit);
    assert.deepEqual([w.calls.filter((m) => m === 'tools/call').length, await w.last()], [goes, end]);
    if (goes) assert.equal(await w.stop(), 'sent', 'a Stop after that is too late');
  }))));
});

test('Send now, pressed right as the time is up: it goes, once, as what they pressed', async (t) => {
  await Promise.all([1, 2, 3, 4].map((at) => t.test(`at moment ${at} of using it`, async (tt) => {
    const w = await alone(tt, { countMs: 60 });
    let [n, pressed] = [0, null];
    w.using = (id) => { w.query = async () => { if ((n += 1) === at) pressed = await w.approvals.decide({ userId: w.sam.id, id, yes: true, message: msg, surface: 'slack', workspaceId: 'T1', actor: 'USAM' }); }; };
    const said = w.use('act', SEND);
    await w.waitFor();
    await w.deliver();
    assert.equal((await said).isError, undefined);
    const [row] = await w.rows();
    assert.deepEqual([w.sends().length, row.status, row.outcome, row.unasked, pressed], [1, 'consumed', 'sent', at > n, at > n ? null : 'approved']);
    assert.ok(n >= 2, 'looked at');
  })));
});

test('in Discord too: until the last look itself lets it go, Stop and switching off keep it here, also for several changes', async (t) => {
  const decide = (w, id, yes) => w.approvals.decide({ userId: w.sam.id, id, yes, message: msg, surface: 'slack', workspaceId: 'T1', actor: 'USAM' });
  /** Somebody has the row while the last look comes by, and then writes this. */
  const held = async (w, id, sql) => {
    const has = Promise.withResolvers();
    const through = w.db.transaction(async (tx) => { await tx.query('SELECT 1 FROM tool_approvals WHERE id = $1 FOR UPDATE', [id]); has.resolve(); await pause(150); if (sql) await tx.query(sql, [id]); });
    await has.promise;
    return through;
  };
  const ways = {
    Stop: [async (w, id) => assert.equal(await decide(w, id, false), 'declined'), false],
    'Stop, being written down': [(w, id) => { w.still = held(w, id, "UPDATE tool_approvals SET status = 'declined', decided_at = now() WHERE id = $1"); return pause(50); }, false],
    'switched off': [(w) => w.turn(false), false],
    'the run was stopped': [(w) => w.db.query('UPDATE runs SET stop_asked_at = now() WHERE id = $1', [w.runId]), false],
    'the app was changed': [(w) => w.db.query('UPDATE bot_discord_apps SET version = 8'), false],
    'everything was paused': [(w) => w.db.query('UPDATE users SET paused_at = now() WHERE id = $1', [w.sam.id]), false],
    'the row was only held': [(w, id) => { w.still = held(w, id); return pause(50); }, true],
    'Send now': [async (w, id) => assert.equal(await decide(w, id, true), 'approved'), true],
    nothing: [async () => {}, true],
  };
  await Promise.all(Object.entries(ways).flatMap(([what, [change, goes]]) => [SEND, { steps: [SEND, SEND] }].map((args) => t.test(`${what}${args.steps ? ', two changes' : ''}`, async (tt) => {
    const w = await alone(tt, { countMs: 60 });
    let was = null;
    w.pause = async ({ approval }) => {
      if (!approval || was) return;
      was = (await w.rows())[0];
      await change(w, approval);
    };
    const said = w.use('act', args);
    await w.waitFor();
    await w.deliver();
    const isError = ((await said) ?? { isError: true }).isError; // no answer at all once the run was stopped
    await w.still;
    assert.deepEqual([was.status, was.dispatched_at], ['pending', null], 'until then it waits');
    assert.deepEqual([isError, w.changed().length], goes ? [undefined, args.steps?.length ?? 1] : [true, 0]);
    const [row] = await w.rows();
    if (goes) assert.deepEqual([row.status, row.outcome, row.unasked, await decide(w, row.id, false)], ['consumed', 'sent', what !== 'Send now', 'sent']);
    else assert.equal(row.dispatched_at, null);
  }))));
});

test('a connected tool: archie lets go only what it knows; what it doesn\'t know asks', () => {
  const linear = { host: 'mcp.linear.app', url: 'https://mcp.linear.app/mcp' };
  const is = (of, tool, args = {}, owner = true) => toolByItself(of, tool, args, owner);
  assert.deepEqual([is(linear, 'list_issues'), is(linear, 'list_issues', {}, false), is(linear, 'save_issue', { title: 'x' }), is(linear, 'save_comment', { body: 'x' }), is(linear, 'save_issue', { title: 'x' }, false), is(linear, 'save_issue', { id: '1', title: 'x' }), is(linear, 'save_issue', { id: '1', title: 'x' }, false)], ['goes', null, 'counts', 'counts', 'counts', 'counts', null]);
  assert.deepEqual([is(linear, 'save_comment', { id: '1', body: 'x' }), is(linear, 'delete_comment'), is(linear, 'get_rid_of'), is({ host: 'mcp.exa.ai', url: 'https://mcp.exa.ai/mcp' }, 'list_issues'), is({ ...linear, url: 'https://mcp.linear.app/other' }, 'save_issue')], Array(5).fill(null));
  assert.equal(is({ host: 'gmailmcp.googleapis.com', url: 'https://gmailmcp.googleapis.com/mcp' }, 'search_threads'), null);
});

test('every change in Discord and Slack has one of the three ways, and what can\'t be undone is never let go at once', () => {
  for (const [service, { CHANGES }] of Object.entries({ discord, slack })) {
    for (const id of Object.keys(AT_ONCE[service])) assert.ok(Object.hasOwn(CHANGES, id), id);
    for (const id of Object.keys(CHANGES)) {
      const way = actsByItself(service, [{ action: id, fields: {} }]);
      if (forGood(service, id, {})) assert.equal(way, FINAL_SENDS.includes(id) ? 'counts' : null, id);
      else assert.equal(way, AT_ONCE[service][id] ? 'goes' : 'counts', id);
    }
  }
  assert.equal(actsByItself('discord', [TOPIC, SEND]), 'counts');
  for (const fields of [{ name: 'x' }, { roles: ['1'] }]) assert.equal(actsByItself('discord', [{ action: 'update_guild_emoji', fields }]), 'counts');
  assert.equal(actsByItself('discord', [TOPIC, TOPIC]), 'goes');
  for (const [service, id, field] of [['discord', 'create_dm', 'nicks'], ['discord', 'create_dm', 'new'], ['slack', 'conversations.mark', 'text']]) assert.equal(actsByItself(service, [{ action: id, fields: { [field]: 'x' } }]), 'counts', field);
  for (const [service, id] of [['discord', 'trigger_typing_indicator'], ['discord', 'add_my_message_reaction'], ['discord', 'delete_pin'], ['slack', 'reactions.add'], ['slack', 'slackLists.update'], ['slack', 'canvases.create']]) assert.equal(actsByItself(service, [{ action: id, fields: {} }]), 'counts', id);
  assert.equal(actsByItself('discord', [{ action: 'crosspost_message', fields: {} }, TOPIC]), null);
});
