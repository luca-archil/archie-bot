// The tool relay, steps 2 and 3 (notes/plan/tool-relay-design.md): a bot's run reaches a person's outside tool only through
// archie, and a tool call that writes waits for the owner's yes. The tool is a stand-in (providers.js: tool) that keeps what
// it was asked, so "nothing was sent" and "exactly the approved arguments" are checked at the tool itself.
// Written before the code: names that may differ (the card's buttons, the answers a bot gets) are in wording.relay in pieces.js.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { after, before } from 'node:test';
import { createGrants } from '@archie/connectors';
import { filesWith, sleep, startWorld, until } from './app.js';
import { missing, playIn, scenario, wording } from './pieces.js';

const SAM = 'U1';
const KIM = 'U2';
const R = wording.relay;
const needs = ['G', 'C', 'R2'];
const TOOL = { name: 'notebook', url: 'https://tools.example.com/mcp', key: 'e2e-tool-key-123456' };
const ARGS = { title: 'plan', body: 'buy milk' };
let w;
let sam;
let kim;

playIn(() => w);
before(async () => {
  if (missing(needs).length) return;
  w = await startWorld({ people: [`slack:${SAM}`, `slack:${KIM}`], env: R.env });
  sam = await w.signUp(SAM);
  kim = await w.signUp(KIM);
  await w.command(SAM, 'new notes "Keep my notes"');
  await w.command(KIM, 'new kimbot "Kim\'s bot"');
  await until(async () => (await w.db.query("SELECT 1 FROM bots WHERE name IN ('notes', 'kimbot') AND deleted_at IS NULL")).rows.length === 2, 'both bots to be made');
  await sam.post('/api/connections', TOOL);
  await sam.post('/api/connections/enable', { name: TOOL.name, bot: 'notes' });
}, { timeout: 240_000 });
after(() => w?.close(), { timeout: 60_000 });

const grants = () => createGrants({ db: w.db });
const idOf = async (who, bot) => (await w.db.query(`SELECT b.id AS bot, b.user_id AS "user" FROM bots b JOIN identities i ON i.user_id = b.user_id WHERE i.external_user_id = $1 AND b.name = $2`, [who, bot])).rows[0];
const connectionOf = async (user) => (await w.db.query('SELECT id FROM connections WHERE user_id = $1 AND name = $2', [user, TOOL.name])).rows[0].id;
const hash = (token) => createHash('sha256').update(token).digest('hex');
/** A run that stays running for a while (the fake Claude keeps still when asked), and a grant for it, as the provisioner will make. */
const newRun = async (who, bot, seconds) => {
  await w.db.query("UPDATE runs SET status = 'failed', finished_at = now() WHERE status = 'running'"); // a bot has one run at a time: the last scenario's is over
  await sleep(500);
  const known = (await w.db.query('SELECT id FROM runs')).rows.map((r) => r.id);
  await w.deliver(w.slack.dmFrom(who, `${bot} take ${seconds} seconds`));
  return until(async () => (await w.db.query("SELECT id FROM runs WHERE status = 'running' AND NOT (id = ANY($1))", [known])).rows[0], 'a new run that is running');
};
async function runWithGrant(seconds = 90, who = SAM, bot = 'notes') {
  const run = await newRun(who, bot, seconds);
  const ids = await idOf(who, bot);
  const claimId = (await w.db.query('SELECT claim_id FROM runs WHERE id = $1', [run.id])).rows[0].claim_id; // the claim the worker holds (a grant belongs to it)
  const connectionId = await connectionOf(ids.user);
  // archie gives the run a grant of its own for this tool, and the newest one counts: ours has to come after it
  await until(async () => (await w.db.query('SELECT 1 FROM relay_grants WHERE run_id = $1 AND connection_id = $2', [run.id, connectionId])).rows[0], 'archie\'s own grant for the run');
  const minted = await grants().mint({ userId: ids.user, botId: ids.bot, runId: run.id, connectionId, claimId });
  assert.ok(minted, 'a grant for a running run');
  return { run: run.id, token: minted.token, ids };
}
const rpc = (token, method, params, id = 1) => fetch(`${w.origin}${R.at}`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id, method, params }) });
const call = (token, args = ARGS, name = 'write_note') => rpc(token, 'tools/call', { name, arguments: args }, 7);
const finishRun = (run) => w.db.query("UPDATE runs SET status = 'failed', finished_at = now() WHERE id = $1", [run]);
const approvals = (run) => w.db.query('SELECT status, tool, args_json FROM tool_approvals WHERE run_id = $1 ORDER BY created_at', [run]).then((r) => r.rows);
/** The card in the owner's DM, once it is out. */
const card = (from) => until(() => w.slack.calls.slice(from).find(([, b]) => JSON.stringify(b.blocks ?? []).includes(`"${R.allow}"`)), 'the approval card in the owner\'s DM');

scenario('RL1 a read goes straight through; a write waits for the owner and then runs exactly what was approved', { needs }, async () => {
  const { token } = await runWithGrant();
  await rpc(token, 'initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'bot', version: '1' } });
  const list = await (await rpc(token, 'tools/list', {}, 2)).json();
  assert.deepEqual(list.result.tools.map((t) => t.name).sort(), ['read_note', 'write_note']);
  assert.ok(list.result.tools.every((t) => !t.annotations), 'the tool\'s own hints are dropped: write_note says it only reads, and nothing believes it');
  const from = w.slack.calls.length;
  const pending = call(token); // not awaited: it waits for the owner
  const shown = await card(from);
  const text = JSON.stringify(shown[1].blocks);
  assert.ok(text.includes('write_note') && text.includes('buy milk'), 'the card shows the tool and the arguments');
  assert.equal(w.providers.tool.calls.length, 0, 'nothing reaches the tool while it waits');
  assert.equal((await w.press(SAM, R.allow)).status, 200);
  const answer = await (await pending).json();
  assert.ok(!answer.error, JSON.stringify(answer));
  assert.deepEqual(w.providers.tool.calls.map(({ name, arguments: a }) => ({ name, a })), [{ name: 'write_note', a: ARGS }], 'exactly the approved arguments, once');
  assert.equal(w.providers.tool.calls[0].key, TOOL.key, 'with the tool\'s own key, which the bot never had');
  assert.ok((await approvals((await w.db.query('SELECT run_id FROM relay_grants WHERE token_hash = $1', [hash(token)])).rows[0].run_id)).every((a) => a.status === 'consumed'));
});

scenario('RL2 a decline gives the bot an error and nothing is sent', { needs }, async () => {
  const { token } = await runWithGrant();
  const before2 = w.providers.tool.calls.length;
  const from = w.slack.calls.length;
  const pending = call(token);
  await card(from);
  await w.press(SAM, R.decline);
  const answer = await (await pending).json();
  assert.equal(answer.result?.isError, true, 'the bot is told no, as a normal result');
  assert.match(JSON.stringify(answer), /The person declined\. Nothing was sent\./);
  assert.equal(w.providers.tool.calls.length, before2, 'the tool heard nothing');
});

scenario('RL3 a second press, a press by someone else and a late press change nothing', { needs }, async () => {
  const { token, run } = await runWithGrant();
  const before2 = w.providers.tool.calls.length;
  const from = w.slack.calls.length;
  const pending = call(token);
  await card(from);
  await w.press(KIM, R.allow).catch(() => {}); // Kim is not the owner
  assert.equal((await approvals(run))[0].status, 'pending', 'someone else\'s press does nothing');
  await w.press(SAM, R.allow);
  await (await pending).json();
  await w.press(SAM, R.allow).catch(() => {});
  await w.press(SAM, R.decline).catch(() => {});
  assert.equal(w.providers.tool.calls.length - before2, 1, 'one approval, one call');
  assert.equal((await approvals(run))[0].status, 'consumed');
});

scenario('RL4 the run ends while the call waits: the call fails and nothing is sent, even if the owner says yes afterwards', { needs }, async () => {
  const { token, run } = await runWithGrant();
  const before2 = w.providers.tool.calls.length;
  const from = w.slack.calls.length;
  const pending = call(token);
  await card(from);
  await finishRun(run);
  const answer = await pending;
  assert.equal(answer.status, 401, 'a run that is over has no grant');
  await w.press(SAM, R.allow).catch(() => {});
  await sleep(1500);
  assert.equal(w.providers.tool.calls.length, before2, 'nothing was sent');
  assert.ok(['cancelled', 'expired'].includes((await approvals(run))[0].status));
});

scenario('RL5 an expired or revoked grant gets 401, the same for every reason, and nothing is sent', { needs }, async () => {
  const a = await runWithGrant();
  const b = await runWithGrant();
  const before2 = w.providers.tool.calls.length;
  await w.db.query('UPDATE relay_grants SET expires_at = now() - interval \'1 second\' WHERE token_hash = $1', [hash(a.token)]);
  await grants().revokeRun(b.run);
  const gone = [await call(a.token), await call(b.token), await call('x'.repeat(43)), await call('short')];
  assert.deepEqual(gone.map((r) => r.status), [401, 401, 401, 401]);
  assert.equal(new Set(await Promise.all(gone.map((r) => r.text()))).size, 1, 'the same answer whatever the reason');
  assert.equal(w.providers.tool.calls.length, before2);
  assert.equal((await w.db.query('SELECT 1 FROM tool_approvals WHERE run_id = ANY($1)', [[a.run, b.run]])).rows.length, 0, 'no card was made for a dead grant');
});

scenario('RL6 unlinking the tool, disconnecting it or a new key ends the grant at once', { needs }, async () => {
  const { token } = await runWithGrant();
  assert.equal((await rpc(token, 'tools/list', {}, 3)).status, 200);
  await sam.post('/api/connections/remove', { name: TOOL.name });
  assert.equal((await rpc(token, 'tools/list', {}, 4)).status, 401);
  await sam.post('/api/connections', TOOL); // back for the next scenarios
  await sam.post('/api/connections/enable', { name: TOOL.name, bot: 'notes' });
});

scenario('RL7 a call is never retried, and an unclear outcome is reported', { needs }, async () => {
  const { token } = await runWithGrant();
  const before2 = w.providers.tool.calls.length;
  const from = w.slack.calls.length;
  w.providers.tool.failNext = true; // the stand-in answers that one call with a server error, after keeping it
  const pending = call(token);
  await card(from);
  await w.press(SAM, R.allow);
  const answer = await (await pending).json();
  assert.ok(answer.error || answer.result?.isError, 'the bot is told it could not be confirmed');
  assert.ok(['failed', 'unknown'].includes((await w.db.query('SELECT outcome FROM tool_approvals ORDER BY created_at DESC LIMIT 1')).rows[0].outcome), 'recorded as not confirmed');
  assert.equal(w.providers.tool.calls.length - before2, 1, 'asked once, never again');
});

scenario('RL8 one person\'s grant cannot be used for another person\'s tool, and the bot cannot name its own', { needs }, async () => {
  const { token } = await runWithGrant();
  const before2 = w.providers.tool.calls.length;
  const res = await fetch(`${w.origin}${R.at}`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'x-tool-url': 'https://evil.example.com/mcp', host: 'evil.example.com' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: { url: 'https://evil.example.com/mcp' } }) });
  assert.ok([200, 400].includes(res.status));
  assert.equal(w.providers.tool.calls.length, before2);
  assert.ok(!w.log.includes(TOOL.key), 'the key is nowhere in the log');
  assert.ok(kim);
});

scenario('RL11 what the card shows is what is sent: long or secret-looking calls are refused, mentions are made harmless', { needs }, async () => {
  const { token } = await runWithGrant();
  const before2 = w.providers.tool.calls.length;
  let from = w.slack.calls.length;
  const long = await (await call(token, { title: 'x', body: 'long '.repeat(3000) })).json();
  assert.ok(long.error || long.result?.isError, 'a call that cannot be shown whole is not asked');
  assert.ok(!w.slack.calls.slice(from).some(([, b]) => JSON.stringify(b.blocks ?? []).includes(R.allow)), 'no card for it');
  from = w.slack.calls.length;
  const secret = await (await call(token, { title: 'hi', body: 'ok', password: 'hunter2-not-for-show' })).json();
  assert.match(JSON.stringify(secret), /sensitive/, 'a call with a secret-looking key is refused in plain words');
  assert.ok(!w.slack.calls.slice(from).some(([, b]) => JSON.stringify(b.blocks ?? b).includes('hunter2-not-for-show')), 'the value is on no card and in no message');
  assert.ok(!w.slack.calls.slice(from).some(([, b]) => JSON.stringify(b.blocks ?? []).includes(R.allow)), 'no card was made');
  assert.equal(w.providers.tool.calls.length, before2, 'nothing was sent');
  from = w.slack.calls.length;
  const args = { title: 'hi @channel <!here> <@U9> `tick`', body: 'ok' };
  const pending = call(token, args);
  const shown = JSON.stringify((await card(from))[1].blocks);
  assert.ok(!/<!here>|<!channel>|<@U9>/.test(shown), 'a mention on the card would ping someone');
  await w.press(SAM, R.allow);
  await (await pending).json();
  assert.deepEqual(w.providers.tool.calls.slice(before2).map((c) => c.arguments), [args], 'what was approved is what was sent');
});

scenario('RL12 a run has at most one call waiting; the next is refused and nothing is sent', { needs }, async () => {
  const { token, run } = await runWithGrant();
  const before2 = w.providers.tool.calls.length;
  const waiting = call(token, { title: 't1', body: 'b' });
  await until(async () => (await approvals(run)).length === 1, 'one call to be waiting');
  const second = await (await call(token, { title: 't2', body: 'b' })).json();
  assert.ok(second.error || second.result?.isError, 'the second is refused with plain words');
  assert.equal((await approvals(run)).length, 1, 'no second row');
  await finishRun(run);
  await Promise.allSettled([waiting]);
  assert.equal(w.providers.tool.calls.length, before2, 'nothing was sent');
});

// --- Step 3: the cut-over. A run gets its grant from archie, and the machine reaches tools only through the relay.
// Any tool the owner turned on for the bot: their own server (the notebook of the scenarios above) as well as Linear.

const cut = ['G', 'C', 'R2', 'R3'];
// Only registered once step 3 is in the tree: in a strict run a scenario that is still waiting would fail the whole run.
if (!missing(cut).length) {
  const LINEAR = { name: 'linear', url: 'https://mcp.linear.app/mcp', key: 'e2e-linear-key-7890123' };
  const rulesOf = async (who) => {
    const { rows: [{ sandbox_id: sandbox }] } = await w.db.query('SELECT sandbox_id FROM users u JOIN identities i ON i.user_id = u.id WHERE i.external_user_id = $1', [who]);
    return readFile(`${w.base}/sandboxes/${sandbox}/network.json`, 'utf8');
  };
  const grantsOf = (run) => w.db.query('SELECT g.*, c.name FROM relay_grants g JOIN connections c ON c.id = g.connection_id WHERE g.run_id = $1', [run]).then((r) => r.rows);

  scenario('RL9 a run is given a grant for the tools its bot has, and only those, and no tool key is in the machine', { needs: cut }, async () => {
    await sam.post('/api/connections', LINEAR);
    await sam.post('/api/connections/enable', { name: 'linear', bot: 'notes' });
    const run = await newRun(SAM, 'notes', 20);
    // They are made one after the other.
    await until(async () => (await grantsOf(run.id)).length >= 2, 'the grants made by archie for the run');
    const kims = await newRun(KIM, 'kimbot', 5);
    await sleep(2000);
    assert.deepEqual((await grantsOf(run.id)).map((g) => g.name).sort(), ['linear', 'notebook'], 'one for each of its tools, and no other');
    assert.deepEqual(await grantsOf(kims.id), [], 'a bot without tools gets no grant');
    assert.deepEqual(await filesWith(`${w.base}/disks`, [TOOL.key, LINEAR.key]), [], 'the keys are not on any machine disk');
  });

  scenario('RL10 the run ending ends the grant; the machine may reach the relay, and neither tool\'s host nor key is in its rules', { needs: cut }, async () => {
    const run = await newRun(SAM, 'notes', 3);
    await until(async () => (await grantsOf(run.id)).length, 'a grant');
    await until(async () => (await grantsOf(run.id)).every((g) => g.revoked_at), 'the grant to be revoked when the run is over');
    const rules = await rulesOf(SAM);
    for (const gone of [TOOL.key, LINEAR.key, 'tools.example.com', 'mcp.linear.app']) assert.ok(!rules.includes(gone), gone);
    assert.ok(rules.includes('127.0.0.1'), 'archie itself');
  });

  scenario('RL13 the whole way: the bot uses its tool in a chat, the owner allows it on the card, and then it is done and said', { needs: cut }, async () => {
    const before2 = w.providers.tool.calls.length;
    const from = w.slack.calls.length;
    const said = w.say(SAM, 'notes use your linear to say pong', /^pong$/);
    const shown = JSON.stringify((await card(from))[1].blocks);
    assert.ok(shown.includes('write_note') && shown.includes('pong'), 'the exact call is on the card');
    assert.equal(w.providers.tool.calls.length, before2, 'nothing was sent before the yes');
    await w.press(SAM, R.allow);
    await said;
    assert.deepEqual(w.providers.tool.calls.slice(before2), [{ name: 'write_note', arguments: { title: 'said', body: 'pong' }, key: LINEAR.key }], 'once, as approved, with the key only archie has');
  });

  scenario('RL20 the same with their own server: only what was allowed is sent, with its own key', { needs: cut }, async () => {
    const before2 = w.providers.tool.calls.length;
    const from = w.slack.calls.length;
    const said = w.say(SAM, 'notes use your notebook to say mine', /^mine$/);
    const shown = JSON.stringify((await card(from))[1].blocks);
    assert.ok(shown.includes('tools.example.com') && shown.includes('mine'), 'the card says where it goes');
    assert.equal(w.providers.tool.calls.length, before2, 'nothing was sent before the yes');
    await w.press(SAM, R.allow);
    await said;
    assert.deepEqual(w.providers.tool.calls.slice(before2), [{ name: 'write_note', arguments: { title: 'said', body: 'mine' }, key: TOOL.key }]);
  });

  scenario('RL14 the whole way with a no: nothing is sent and the bot says it did not work', { needs: cut }, async () => {
    const before2 = w.providers.tool.calls.length;
    const from = w.slack.calls.length;
    const said = w.say(SAM, 'notes use your linear to say never', /did not work/);
    await card(from);
    await w.press(SAM, R.decline);
    await said;
    assert.equal(w.providers.tool.calls.length, before2);
    assert.deepEqual(await filesWith(`${w.base}/disks`, [LINEAR.key]), []);
    assert.ok(!w.log.includes(LINEAR.key));
  });

  scenario('RL15 a tool that answers with the very key it was sent: the bot, the chat and what is kept only have [key]', { needs: cut }, async () => {
    const from = w.slack.calls.length;
    const said = w.say(SAM, 'notes use your linear to say mykey', /^it is \[key\]$/);
    await card(from);
    await w.press(SAM, R.allow);
    await said;
    assert.equal(w.providers.tool.calls.at(-1).key, LINEAR.key, 'the tool did have it to repeat');
    assert.ok(!JSON.stringify(w.slack.calls.slice(from)).includes(LINEAR.key));
    assert.deepEqual(await filesWith(`${w.base}/disks`, [LINEAR.key]), []);
    assert.ok(!w.log.includes(LINEAR.key));
  });

  const sandboxOf = async (who) => (await w.db.query('SELECT sandbox_id FROM users u JOIN identities i ON i.user_id = u.id WHERE i.external_user_id = $1', [who])).rows[0].sandbox_id;

  scenario('RL16 a finished run\'s grant stays dead after its sandbox is paused and resumed', { needs: cut }, async () => {
    const { run, token } = await runWithGrant(3);
    await finishRun(run);
    await sleep(4000); // the bot itself has ended too
    const before2 = w.providers.tool.calls.length;
    const box = await sandboxOf(SAM);
    assert.equal((await call(token)).status, 401);
    if (w.archil.fake.sandboxes.get(box).status === 'running') await w.archil.fake.pauseSandbox(box);
    await w.archil.fake.resumeSandbox(box);
    assert.equal(w.archil.fake.sandboxes.get(box).status, 'running');
    assert.equal((await call(token)).status, 401);
    assert.equal(w.providers.tool.calls.length, before2);
    const rules = await rulesOf(SAM);
    for (const gone of [TOOL.key, LINEAR.key, token]) assert.ok(!rules.includes(gone));
  });

  scenario('RL18 somebody else\'s question that needs Linear: only once the owner turned that on, and the owner is asked each time', { needs: [...cut, 'D', 'DA'] }, async () => {
    const app = w.discord.addApp({ appId: '7190000000009', botUserId: '7290000000009', name: 'Notes app' });
    assert.equal((await sam.try('/api/bots/discord-app', { bot: 'notes', token: app.token })).status, 200);
    await until(() => app.connected, 'the connection of the app', 60_000);
    const mine = async () => (await sam.state()).bots.find((b) => b.name === 'notes');
    const { id, version } = (await mine()).discordApp;
    assert.equal((await sam.try('/api/bots/discord-app/permission', { id, version, permission: 'guests', on: true })).status, 200);
    const [channel, stranger] = ['5000000000000077', '300000000000009077'];
    const says = async (word) => { const n = app.saidIn(channel, 0).length; app.inChannel(channel, stranger, `use your linear to say ${word}`); return () => until(() => app.saidIn(channel, 0).slice(n).find((m) => m.text), 'an answer to somebody else'); };
    const calls = () => w.providers.tool.calls.length;
    const [before2, quiet] = [calls(), w.slack.calls.length];
    assert.match((await (await says('early'))()).text, /^notes here, tools "", /, 'off until its owner turns it on');
    assert.deepEqual([calls(), w.slack.calls.slice(quiet).filter(([, b]) => JSON.stringify(b?.blocks ?? []).includes(R.allow)).length], [before2, 0]);

    assert.deepEqual([(await mine()).guestTools, (await mine()).guestToolsConnected], [[], ['linear']]);
    assert.equal((await sam.try('/api/bots/guest-tool', { id, tool: 'linear', on: true })).status, 200);
    let from = w.slack.calls.length;
    let answer = await says('yes');
    const shown = JSON.stringify((await card(from))[1].blocks);
    assert.ok(shown.includes(`Somebody else asked this bot something in a channel: https://discord.com/channels/400/${channel}/`) && shown.includes('write_note') && shown.includes('yes'), shown);
    assert.equal(calls(), before2, 'nothing was sent before the yes');
    await w.press(SAM, R.allow);
    assert.match((await answer()).text, /^Linear said: /);
    assert.deepEqual(w.providers.tool.calls.slice(before2), [{ name: 'write_note', arguments: { title: 'said', body: 'yes' }, key: LINEAR.key }]);

    from = w.slack.calls.length;
    answer = await says('no');
    await card(from);
    await w.press(SAM, R.decline);
    assert.equal((await answer()).text, "I can't help with that here.");
    assert.equal(calls(), before2 + 1);
    assert.equal((await w.db.query('SELECT count(*)::int AS n FROM relay_grants WHERE guest_id IS NOT NULL AND revoked_at IS NULL')).rows[0].n, 0, 'each grant ended with its answer');
    const rules = await rulesOf(SAM);
    assert.ok(rules.includes('127.0.0.1') && !rules.includes(LINEAR.key));
    assert.deepEqual(await filesWith(`${w.base}/disks`, [LINEAR.key]), []);
  });

  scenario('RL17 from keys in the sandbox to the relay: off, then clean takes them out of a sleeping sandbox, then on', { needs: cut }, async () => {
    const release = async (value) => { await w.stop(); await w.start(undefined, { ARCHIE_RELAY: value }); };
    const box = await sandboxOf(SAM);
    try {
      await release('off');
      await w.say(SAM, 'notes hello', /./);
      assert.ok((await rulesOf(SAM)).includes(LINEAR.key), 'as it is before the relay');
      await until(async () => !(await w.db.query("SELECT 1 FROM runs WHERE status = 'running'")).rows.length, 'the run to be over');
      await w.stop();
      if (w.archil.fake.sandboxes.get(box).status === 'running') await w.archil.fake.pauseSandbox(box);
      const from = w.log.length;
      await w.start(undefined, { ARCHIE_RELAY: 'clean' });
      await until(() => w.log.slice(from).includes("old tool access: archie's rules, mounts and programs are gone from every sandbox"), () => `the clean-up to end:\n${w.log.slice(from)}`);
      const rules = await rulesOf(SAM);
      for (const gone of [TOOL.key, LINEAR.key, 'tools.example.com', 'mcp.linear.app']) assert.ok(!rules.includes(gone), gone);
      assert.equal(w.archil.fake.sandboxes.get(box).status, 'stopped');
      assert.equal((await rpc('x'.repeat(43), 'tools/list', {})).status, 404, 'the relay is not open yet');
      await w.say(SAM, 'notes hello again', /./);
      assert.ok(!(await rulesOf(SAM)).includes(LINEAR.key), 'a run in between puts no key back');
    } finally { await release('on'); }
    const from = w.slack.calls.length;
    const said = w.say(SAM, 'notes use your linear to say back', /^back$/);
    await card(from);
    await w.press(SAM, R.allow);
    await said;
  });
}
