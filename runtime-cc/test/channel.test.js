// A run whose answer other people can read (--channel-dir) works without what the bot keeps. What the real Claude Code makes of
// these settings is checked in binary.test.js.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { mkdir, readdir, readFile, realpath, symlink, writeFile } from 'node:fs/promises';
import { JOB_MAX, PERSONA_LIMITS, renderAgents } from '@archie/core';
import { makeEnv, readJson, runFixture } from './helpers.js';

async function world(t) {
  const env = await makeEnv();
  t.after(env.cleanup);
  await writeFile(path.join(env.botDir, 'memory', 'index.md'), '- likes teal\n');
  await mkdir(path.join(env.base, 'channels'));
  const channelDir = path.join(await realpath(env.base), 'channels', 'b1');
  const run = async (o = {}, fixture = 'success') => {
    const { result, fake } = await runFixture(env, fixture, { channelDir, ...o });
    const { argv, cwd, env: vars } = await fake.args();
    const after = (name) => argv[argv.indexOf(name) + 1];
    return { result, argv, cwd, vars, settings: JSON.parse(after('--settings')), prompt: after('--append-system-prompt') };
  };
  return { env, channelDir, run };
}

test('the longest personality and job that can be saved are told whole, also beside long notes and in a script of 3 bytes a letter', async (t) => {
  const { env, run } = await world(t);
  const agents = renderAgents({ name: 'x', displayName: '語'.repeat(PERSONA_LIMITS.displayName), personality: '語'.repeat(PERSONA_LIMITS.personality), greeting: '語'.repeat(PERSONA_LIMITS.greeting), job: `${'語'.repeat(JOB_MAX - 1)}終` });
  await writeFile(path.join(env.botDir, 'AGENTS.md'), agents);
  for (const file of [path.join(env.botDir, 'memory', 'index.md'), path.join(env.userDir, 'profile', 'index.md')]) await writeFile(file, '語'.repeat(20_000));
  for (const o of [{}, { channelDir: null }]) {
    const { result, prompt } = await run(o);
    assert.equal(result.status, 'succeeded');
    assert.ok(prompt.includes(agents.trim()));
    assert.equal(prompt.split('[... cut at 20000 bytes').length - 1, o.channelDir === null ? 2 : 0, 'the notes and the profile keep their limit');
  }
});

test('in a channel the bot knows its job, and none of its notes, files, logs and profile are given or open to it', async (t) => {
  const { env, channelDir, run } = await world(t);
  await mkdir(path.join(env.botDir, 'outbox'));
  await writeFile(path.join(env.botDir, 'outbox', 'fact-aaaaaaaaaa'), 'Wants to be called Boss');
  const { result, argv, cwd, vars, settings, prompt } = await run({ runId: 'c1' });
  assert.equal(result.status, 'succeeded');
  assert.equal(cwd, path.join(channelDir, 'work'));
  assert.ok(prompt.includes('You help the user plan their day.') && prompt.includes('direct message'), prompt);
  assert.ok(!/teal|name: Sam|archie remember-about-user/.test(prompt), prompt);
  assert.ok(!argv.includes('--add-dir'));
  assert.equal(result.suggestions, undefined, 'nor is anything suggested about the user');
  assert.deepEqual([vars.ARCHIE_BOT_DIR, vars.CLAUDE_CODE_DISABLE_ATTACHMENTS, vars.CLAUDE_CODE_TMPDIR], [undefined, '1', path.join(channelDir, 'tmp')]);
  const [bot, user, home] = await Promise.all([env.botDir, env.userDir, env.homeDir].map((d) => realpath(d)));
  const { denyRead, denyWrite, allowRead } = settings.sandbox.filesystem;
  for (const d of [bot, user, home]) {
    assert.ok(denyRead.includes(d) && denyWrite.includes(d) && !allowRead.includes(d), d);
    for (const kind of ['Read', 'Edit']) assert.ok(settings.permissions.deny.includes(`${kind}(/${d}/**)`), `${kind} ${d}`);
  }
  // The guard as this run was given it.
  const refused = (tool_name, file_path) => {
    const r = spawnSync('/bin/sh', ['-c', settings.hooks.PreToolUse[0].hooks[0].command], { encoding: 'utf8', input: JSON.stringify({ tool_name, tool_input: { file_path }, cwd }) });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.includes('"deny"');
  };
  for (const p of [path.join(bot, 'memory', 'index.md'), path.join(bot, 'AGENTS.md'), path.join(bot, 'runs', 'c1', 'event.json'), path.join(user, 'profile', 'index.md'), path.join(path.dirname(channelDir), 'b2', 'work', 'x')]) {
    assert.deepEqual([refused('Read', p), refused('Write', p)], [true, true], p);
  }
  assert.deepEqual([refused('Read', 'own.txt'), refused('Write', path.join(cwd, 'own.txt'))], [false, false]);
  // Of its folder nothing is kept.
  assert.equal((await readJson(path.join(env.botDir, 'runs', 'c1', 'result.json'))).status, 'succeeded');
  assert.deepEqual(await readdir(path.dirname(channelDir)), []);
});

test('a channel leaves nothing of what was said there in the logs, which a direct message can read', async (t) => {
  const { env, run } = await world(t);
  const logs = async (id) => (await Promise.all(['event.json', 'transcript.jsonl', 'result.json'].map((f) => readFile(path.join(env.botDir, 'runs', id, f), 'utf8'))));
  const event = { kind: 'message', text: 'SAID-THERE', context: 'READ-THERE' };
  for (const fixture of ['success', 'not-logged-in']) {
    const { result } = await run({ runId: `room-${fixture}`, event }, fixture);
    assert.ok(result.reply.length > 3);
    const [said, steps, went] = await logs(`room-${fixture}`);
    assert.deepEqual(JSON.parse(said).event, { kind: 'message' });
    assert.equal(steps, '');
    assert.deepEqual(Object.keys(JSON.parse(went)).sort(), ['finishedAt', 'limits', 'loginExpired', 'reason', 'runId', 'sessionId', 'startedAt', 'status', 'turns', 'usage']);
    assert.ok(![said, steps, went].join('').includes(JSON.stringify(result.reply).slice(1, -1)));
  }
  const dm = await run({ runId: 'dm', event, channelDir: null }); // control: there they are kept
  const all = (await logs('dm')).join('');
  assert.ok(all.includes('SAID-THERE') && all.includes(JSON.stringify(dm.result.reply).slice(1, -1)));
});

test('in a channel only a session made there goes on; with another one, which can hold the notes, a new one starts', async (t) => {
  const { env, channelDir, run } = await world(t);
  const id = '11111111-1111-4111-8111-111111111111';
  const made = async (folder) => {
    const dir = path.join(env.homeDir, '.claude', 'projects', folder.replace(/[^a-zA-Z0-9]/g, '-'));
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, `${id}.jsonl`), '');
  };
  await made(await realpath(env.botDir));
  const other = await run({ resumeSessionId: id, runId: 's1' });
  assert.ok(!other.argv.includes('--resume') && !other.argv.includes(id));
  assert.ok(other.argv.includes('--session-id'));
  assert.notEqual(other.result.sessionId, id);
  assert.equal((await readJson(path.join(env.botDir, 'runs', 's1', 'event.json'))).resumed, false);
  await made(path.join(channelDir, 'work'));
  const own = await run({ resumeSessionId: id });
  assert.equal(own.argv[own.argv.indexOf('--resume') + 1], id);
  const dm = await run({ resumeSessionId: id, channelDir: null });
  assert.equal(dm.argv[dm.argv.indexOf('--resume') + 1], id);
});

test('its folder is emptied first, a link there is not followed, and it is on no disk', async (t) => {
  const { env, channelDir, run } = await world(t);
  await mkdir(path.join(channelDir, 'work'), { recursive: true });
  await writeFile(path.join(channelDir, 'work', 'left.txt'), 'from a run that was cut off');
  assert.equal((await run()).result.status, 'succeeded');
  assert.deepEqual(await readdir(path.dirname(channelDir)), []);
  await symlink(env.botDir, channelDir);
  const { result, cwd } = await run();
  assert.deepEqual([result.status, cwd], ['succeeded', path.join(channelDir, 'work')]);
  assert.equal(await readFile(path.join(env.botDir, 'memory', 'index.md'), 'utf8'), '- likes teal\n');
  for (const bad of ['channels/b1', path.join(env.botDir, 'b1'), path.join(env.userDir, 'b1'), path.join(env.homeDir, 'b1'), env.botDir]) {
    await assert.rejects(runFixture(env, 'success', { channelDir: bad }), /channelDir must be/, bad);
  }
  assert.equal(await readFile(path.join(env.botDir, 'AGENTS.md'), 'utf8'), 'You help the user plan their day.\n');
});
