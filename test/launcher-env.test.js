// Each process gets only the secrets it uses: the gateway, which faces the internet, has an allowlist.
import test from 'node:test';
import assert from 'node:assert/strict';
import { GATEWAY_ENV, forApp } from '../deploy/start.js';

const env = {
  PATH: '/bin', DATABASE_URL: 'x', ARCHIE_VAULT_KEY: 'k', ARCHIE_VAULT_FILE: 'f', ARCHIE_DISCORD_KEY: 'd', ARCHIE_DISCORD_FILE: 'df',
  ARCHIE_BACKUP_DIR: 'b', ARCHIE_BACKUP_KEY: 'bk', DISCORD_BOT_TOKEN: 't', ARCHIL_API_KEY: 'the-real-key', ANTHROPIC_API_KEY: 'a',
  SLACK_CLIENT_SECRET: 's', DISCORD_CLIENT_SECRET: 'c', SOME_SECRET_ADDED_LATER: 'z', SLACK_SIGNING_SECRET: 'ss', SLACK_BOT_TOKEN: 'sb',
};

test('the gateway gets exactly the names it reads and a stand-in for the Archil key, never the key', () => {
  const gateway = forApp('gateway', env);
  assert.deepEqual(Object.keys(gateway).sort(), ['ARCHIE_DISCORD_FILE', 'ARCHIE_DISCORD_KEY', 'ARCHIL_API_KEY', 'DATABASE_URL', 'DISCORD_BOT_TOKEN', 'PATH', 'SLACK_BOT_TOKEN', 'SLACK_SIGNING_SECRET']);
  assert.notEqual(gateway.ARCHIL_API_KEY, 'the-real-key');
  for (const k of ['ARCHIE_VAULT_KEY', 'ARCHIE_VAULT_FILE', 'ARCHIE_BACKUP_DIR', 'ARCHIE_BACKUP_KEY', 'ANTHROPIC_API_KEY', 'SLACK_CLIENT_SECRET', 'DISCORD_CLIENT_SECRET', 'SOME_SECRET_ADDED_LATER']) assert.equal(k in gateway, false, k);
});

test('with no Archil key set the gateway has none either, and its list names no vault, backup or account secret', () => {
  const rest = { ...env };
  delete rest.ARCHIL_API_KEY;
  assert.equal('ARCHIL_API_KEY' in forApp('gateway', rest), false);
  assert.deepEqual(GATEWAY_ENV.filter((k) => /VAULT|BACKUP|ANTHROPIC|CLIENT_SECRET|ARCHIL_API/.test(k)), []);
});

test('the web process and the worker keep the whole environment', () => {
  assert.deepEqual(forApp('web', env), env);
  assert.deepEqual(forApp('worker', env), env);
});

test('separate users: the launcher refuses to start unless it is root, and says why', async () => {
  const { start } = await import('../deploy/start.js');
  assert.throws(() => start({ env: { ARCHIE_SEPARATE_USERS: 'on', PORT: '0' }, getuid: () => 1000 }), /did not start as root/);
  const { prepare } = await import('../deploy/isolate.js');
  // Each with a word of its own: the day log has nothing else of the error, and "ERROR" did not say why live stopped on Dec 23.
  await assert.rejects(prepare({ env: {}, getuid: () => 1000 }), { code: 'NOT_ROOT', message: /did not start as root/ });
  await assert.rejects(prepare({ env: {}, getuid: () => 0 }), { code: 'NO_VAULT_FILE' });
  await assert.rejects(prepare({ env: { ARCHIE_DISCORD_FILE: '/a/d.json' }, getuid: () => 0 }), { code: 'NO_VAULT_FILE' });
  await assert.rejects(prepare({ env: { ARCHIE_VAULT_FILE: '/a/keys.json', ARCHIE_DISCORD_FILE: '/b/d.json' }, getuid: () => 0 }), { code: 'DISCORD_FILE_ELSEWHERE', message: /one directory/ });
  await assert.rejects(prepare({ env: { ARCHIE_VAULT_FILE: '/a/keys.json', ARCHIE_DISCORD_FILE: '/a/d.json', ARCHIE_BACKUP_DIR: '/x' }, getuid: () => 0 }), { code: 'BACKUP_DIR' });
});

// The names live's environment really has. Release 2 was only ever tested with one more, and refused to start there on Dec 23.
test('separate users: the disk step takes exactly the names live has, and tells web and worker, not the gateway, where the Discord tokens go', async () => {
  const { readFile, mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { discordFile, prepare } = await import('../deploy/isolate.js');
  const { LIVE_SECRETS, DISCORD_SECRETS } = await import('../deploy/archil-plan.js');
  const text = await readFile(new URL('../deploy/test/live-environment.env', import.meta.url), 'utf8');
  const live = Object.fromEntries(text.split('\n').filter((line) => line && !line.startsWith('#')).map((line) => { const [name, ...value] = line.split('='); return [name, value.join('=')]; }));
  for (const name of [...LIVE_SECRETS, ...DISCORD_SECRETS, 'DATABASE_URL', 'ARCHIE_VAULT_FILE', 'ARCHIE_LOG_DIR']) assert.ok(name in live, name);
  for (const name of ['ARCHIE_DISCORD_FILE', 'ARCHIE_DISCORD_KEY', 'ARCHIE_SEPARATE_USERS', 'ARCHIE_OWN_APPS', 'ARCHIE_SETTINGS']) assert.ok(!(name in live), `live has no ${name}`);
  assert.equal(discordFile(live), '/mnt/archil/discord-keys.json');
  assert.equal(discordFile({ ...live, ARCHIE_DISCORD_FILE: '' }), '/mnt/archil/discord-keys.json');
  assert.equal(discordFile({ ...live, ARCHIE_DISCORD_FILE: '/mnt/archil/other.json' }), '/mnt/archil/other.json', 'a place that is named stays');
  assert.equal(discordFile({}), undefined);
  const dir = await mkdtemp(join(tmpdir(), 'live-names-'));
  try {
    // No such folder: nothing to hand over, so the step gets as far as the environment without being root.
    const env = { ...live, ARCHIE_VAULT_FILE: join(dir, 'none/keys.json'), ARCHIE_LOG_DIR: join(dir, 'none/logs'), ARCHIE_OWN_APPS: 'on' };
    await assert.rejects(prepare({ env, getuid: () => 0, runtime: 'not/absolute' }), { code: 'RUNTIME_FOLDER' });
    for (const name of ['web', 'worker']) assert.equal(forApp(name, env, [], true).ARCHIE_DISCORD_FILE, join(dir, 'none/discord-keys.json'), name);
    assert.ok(!('ARCHIE_DISCORD_FILE' in forApp('gateway', env, [], true)));
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('separate users: every program has its own user; the gateway has its own group and no extra groups at all, web and worker share one main group', async () => {
  const { USERS, GROUPS } = await import('../deploy/isolate.js');
  const names = ['gateway', 'web', 'worker', 'supervisor'];
  assert.equal(new Set(names.map((n) => USERS[n].uid)).size, 4);
  assert.equal(new Set(names.map((n) => USERS[n].gid)).size, 3);
  assert.equal(USERS.web.gid, GROUPS.app);
  assert.equal(USERS.worker.gid, GROUPS.app);
  assert.notEqual(USERS.gateway.gid, GROUPS.app);
  for (const n of names) assert.deepEqual(USERS[n].groups, [], `${n}: the data disk ignores extra groups, so none are relied on`);
});

test('separate users: giving up root is proved (no way back, no capability), and a failure stops everything', async () => {
  const { drop } = await import('../deploy/isolate.js');
  const calls = [];
  const me = process.getuid();
  const proc = {
    setgroups: (g) => calls.push(['groups', g]), setgid: (g) => calls.push(['gid', g]), setuid: (u) => { calls.push(['uid', u]); if (u === 0 && calls.some((c) => c[0] === 'uid' && c[1] !== 0)) throw new Error('EPERM'); },
    getuid: () => me, geteuid: () => me, getgid: () => process.getgid(), getegid: () => process.getegid(),
  };
  if (me !== 0) {
    await drop({ uid: me, gid: process.getgid(), groups: [] }, proc);
    assert.deepEqual(calls.map((c) => c[0]), ['groups', 'gid', 'uid', 'uid']);
  }
  // A process that can go back to root is refused.
  await assert.rejects(drop({ uid: me, gid: process.getgid(), groups: [] }, { ...proc, setuid: () => {} }), { code: 'ROOT_KEPT', message: /could not give up root/ });
  if (me !== 0) await assert.rejects(drop({ uid: me, gid: process.getgid(), groups: [] }, { ...proc, geteuid: () => 0 }), { code: 'USER_NOT_CHANGED' });
});

test('separate users: web and worker get a list too (families of names), and the gateway still the shorter one', async () => {
  const { forApp } = await import('../deploy/start.js');
  const env = { PATH: '/bin', DATABASE_URL: 'x', ARCHIE_VAULT_KEY: 'k', ARCHIE_SEPARATE_USERS: 'on', SLACK_CLIENT_SECRET: 's', ARCHIL_API_KEY: 'a', RANDOM_THING: '1', AWS_SECRET_ACCESS_KEY: 'z' };
  for (const name of ['web', 'worker']) {
    const got = forApp(name, env, [], true);
    assert.equal(got.RANDOM_THING, undefined);
    assert.equal(got.AWS_SECRET_ACCESS_KEY, undefined);
    assert.equal(got.ARCHIE_SEPARATE_USERS, undefined);
    assert.equal(got.ARCHIE_VAULT_KEY, 'k');
  }
  assert.equal(forApp('gateway', env, [], true).ARCHIE_VAULT_KEY, undefined);
  assert.deepEqual(forApp('web', env), env, 'without separate users nothing changes');
});

test('separate users: the supervisor stops its programs over the channel, never by signal, and closing the channel is the last resort', async () => {
  const { start } = await import('../deploy/start.js');
  const { EventEmitter } = await import('node:events');
  const kids = [];
  const launch = (file, args) => {
    const c = Object.assign(new EventEmitter(), { connected: true, sent: [], signals: [], file, args,
      send(m) { this.sent.push(m); }, kill(s) { this.signals.push(s); }, disconnect() { this.connected = false; this.emit('exit', null, 'SIGKILL'); } });
    kids.push(c);
    return c;
  };
  const s = start({ env: { ARCHIE_SEPARATE_USERS: 'on', PORT: '0' }, getuid: () => 0, launch, dropTo: async () => {}, stopMs: 50, firstHealthMs: 60_000 });
  assert.deepEqual(kids.map((k) => k.args[0]).sort(), ['gateway', 'web', 'worker'], 'each is started through drop.js with its own name');
  assert.ok(kids.every((k) => k.file.endsWith('drop.js')));
  s.stop();
  assert.ok(kids.every((k) => k.sent[0] === 'stop' && k.signals.length === 0), 'asked, with no signal');
  await s.done;
  assert.ok(kids.every((k) => !k.connected && k.signals.length === 0), 'closed after the wait, still with no signal');
});

test('own apps are off unless the program has proved it runs as its own user: the launcher never passes that on from outside', async () => {
  const { forApp } = await import('../deploy/start.js');
  const env = { PATH: '/bin', ARCHIE_ISOLATED: 'proven', ARCHIE_DISCORD_KEY: 'k' };
  for (const separate of [false, true]) {
    for (const name of ['gateway', 'web', 'worker']) assert.equal(forApp(name, env, [], separate).ARCHIE_ISOLATED, undefined, `${name} ${separate}`);
  }
  const { createDiscordApps } = await import('../apps/web/src/discord-apps.js');
  const off = createDiscordApps({ db: null, vault: {}, attach: false, inspect: async () => ({}) });
  await assert.rejects(off.set('u', 'bot', 'token'), { code: 'discord_off' });
});

test('the end-to-end stand-in for isolation works only outside production', async () => {
  const { start } = await import('../deploy/start.js');
  const { EventEmitter } = await import('node:events');
  const run = async (env) => {
    const seen = [];
    const launch = (file, args, o) => {
      seen.push(o.env.ARCHIE_ISOLATED);
      const c = Object.assign(new EventEmitter(), { connected: true, kill() { this.emit('exit', null, 'SIGTERM'); } });
      return c;
    };
    const s = start({ env: { PORT: '0', ...env }, launch, stopMs: 20, firstHealthMs: 60_000 });
    s.stop();
    await s.done;
    return seen[0];
  };
  assert.equal(await run({ ARCHIE_E2E_FAKE_ISOLATION: 'yes' }), 'proven');
  assert.equal(await run({ ARCHIE_E2E_FAKE_ISOLATION: 'yes', NODE_ENV: 'production' }), undefined);
  assert.equal(await run({}), undefined);
});

test('the real release entrypoint fails closed with separate users when it is not root, and never serves', async () => {
  const { spawnSync } = await import('node:child_process');
  if (process.getuid() === 0) return; // as root it would prepare real disks: only the refusal is tested here
  const run = spawnSync(process.execPath, ['deploy/release.js', 'start', 'a'.repeat(64)], {
    env: { PATH: process.env.PATH, ARCHIE_SEPARATE_USERS: 'on', PORT: '0' }, encoding: 'utf8', timeout: 60_000 });
  assert.notEqual(run.status, 0);
  assert.match(run.stderr + run.stdout, /step failed|stopped before serving|root/);
});

test('release.js puts users first: isolation, then the backup and migration as the worker, then the launcher', async () => {
  const { readFile } = await import('node:fs/promises');
  const source = await readFile(new URL('../deploy/release.js', import.meta.url), 'utf8');
  const at = (text) => source.indexOf(text);
  assert.ok(at("await import('./isolate.js')") > 0 && at("await import('./isolate.js')") < at("await import('@archie/db')"));
  assert.ok(at('await prepare(') > 0 && at('await dropToImageUser(') > at('await prepare('));
  assert.ok(at('await dropToImageUser(') < at("await import('@archie/db')"), 'the disk is handed over before the backup needs it');
  assert.ok(at("forApp('worker'") > 0 && at("forApp('worker'") < at("({ start } = await import('./start.js'))"));
});

test('separate users: the backup and migration step\'s start lines reach the day log through the launcher, anything else only the console', async () => {
  const { spawn } = await import('node:child_process');
  const { keepStartLines } = await import('../deploy/disk-log.js');
  const step = `console.log('start: pre-migration backup taken (9 pending, 84595 bytes)'); console.log('a library line');
    console.log('start: \\u001b[31mcolour'); console.log('start: ' + 'x'.repeat(501)); console.log('start: database schema up to date, applied 0016');`;
  const child = spawn(process.execPath, ['-e', step], { stdio: ['ignore', 'pipe', 'inherit'] });
  const [saved, other] = [[], []];
  await keepStartLines(child.stdout, { log: (l) => saved.push(l), other: (l) => other.push(l) });
  assert.deepEqual(saved, ['start: pre-migration backup taken (9 pending, 84595 bytes)', 'start: database schema up to date, applied 0016']);
  assert.equal(other.length, 3);
  const { readFile } = await import('node:fs/promises');
  const source = await readFile(new URL('../deploy/release.js', import.meta.url), 'utf8');
  assert.match(source, /keepStartLines\(child\.stdout, \{ log,/);
  assert.match(source, /if \(prep\) \{\s*const made = await steps\(\);[^\n]*\n[^\n]*process\.send\(\{ logins: made, backup \}[^\n]*\n\s*await printed\(\);\s*process\.exit\(0\);\s*\}/);
  assert.match(source, /if \(prep\) await printed\(\);[^\n]*\n\s*throw error;/);
});

test('separate users: the last line of the backup and migration step is not lost when much is still queued and the step ends or fails', async () => {
  const { spawn } = await import('node:child_process');
  const { keepStartLines } = await import('../deploy/disk-log.js');
  const url = new URL('../deploy/disk-log.js', import.meta.url).href;
  const run = async (end) => {
    const step = `const { printed } = await import(${JSON.stringify(url)});
      for (let i = 0; i < 20000; i++) console.log('x'.repeat(200)); console.log('start: the last line'); ${end}`;
    const child = spawn(process.execPath, ['--input-type=module', '-e', step], { stdio: ['ignore', 'pipe', 'ignore'] });
    const code = new Promise((resolve) => { child.on('exit', resolve); });
    const saved = [];
    let others = 0;
    await keepStartLines(child.stdout, { log: (l) => saved.push(l), other: () => { others++; } });
    return { code: await code, saved, others };
  };
  const whole = { saved: ['start: the last line'], others: 20000 };
  const [ended, failed, cut] = await Promise.all([run('await printed(); process.exit(0);'), run("await printed(); throw new Error('stop');"), run('process.exit(0);')]);
  assert.deepEqual(ended, { code: 0, ...whole });
  assert.deepEqual(failed, { code: 1, ...whole });
  assert.deepEqual(cut.saved, [], 'without waiting the line is lost, so this test can tell');
});

test('what an earlier run left on the disk changes hands, links are not followed', async () => {
  const { ownTree } = await import('../deploy/isolate.js');
  const { mkdtemp, mkdir, writeFile, symlink, stat, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = await mkdtemp(join(tmpdir(), 'own-'));
  try {
    await mkdir(join(dir, 'backups/pre-a'), { recursive: true, mode: 0o700 });
    await writeFile(join(dir, 'backups/pre-a/complete.json'), '{}', { mode: 0o600 });
    await symlink('/etc/passwd', join(dir, 'link'));
    await ownTree(dir, process.getuid(), process.getgid());
    await ownTree(join(dir, 'missing'), 1, 1); // nothing there: nothing to do
    assert.equal((await stat(join(dir, 'backups/pre-a'))).mode & 0o777, 0o700, 'modes stay');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('preparing never follows a link: not as the root, not inside, not for a vault or lock path', async () => {
  const { ownTree, prepare } = await import('../deploy/isolate.js');
  const { mkdtemp, mkdir, writeFile, symlink, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = await mkdtemp(join(tmpdir(), 'own-link-'));
  try {
    await mkdir(join(dir, 'target'));
    await symlink(join(dir, 'target'), join(dir, 'root-link'));
    await assert.rejects(ownTree(join(dir, 'root-link'), process.getuid(), process.getgid()), /link/);
    await mkdir(join(dir, 'data'));
    await writeFile(join(dir, 'real'), 'x');
    await symlink(join(dir, 'real'), join(dir, 'data/keys.json'));
    await assert.rejects(prepare({ env: { ARCHIE_VAULT_FILE: join(dir, 'data/keys.json'), ARCHIE_DISCORD_FILE: join(dir, 'data/d.json') }, getuid: () => 0 }), /link|EPERM/);
    await assert.rejects(ownTree(join(dir, 'root-link'), process.getuid(), process.getgid()), { code: 'DISK_LINK' });
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('the day log is never written through a link', async () => {
  const { diskLogs } = await import('../deploy/disk-log.js');
  const { mkdtemp, writeFile, symlink, readFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = await mkdtemp(join(tmpdir(), 'daylog-'));
  try {
    const target = join(dir, 'victim');
    await writeFile(target, 'keep');
    const logs = join(dir, 'logs');
    const said = [];
    const save = diskLogs(logs, (line) => said.push(line));
    save(undefined); // makes the folder
    await symlink(target, join(logs, `${new Date().toISOString().slice(0, 10)}.log`));
    save('written\n');
    assert.equal(await readFile(target, 'utf8'), 'keep');
    assert.ok(said.length >= 1);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('separate users: the gateway gets the key and folder of web\'s copy and not the Discord vault; only web and the gateway get the key', async () => {
  const { forApp } = await import('../deploy/start.js');
  const env = { PATH: '/bin', ARCHIE_DISCORD_KEY: 'k1', ARCHIE_DISCORD_FILE: '/d/discord.json', ARCHIE_GATEWAY_KEY: 'k2', ARCHIE_GATEWAY_DIR: '/tmp/gw', ARCHIE_VAULT_KEY: 'k3', ARCHIE_OWN_APPS: 'on' };
  const gateway = forApp('gateway', env, [], true);
  assert.deepEqual([gateway.ARCHIE_GATEWAY_KEY, gateway.ARCHIE_GATEWAY_DIR], ['k2', '/tmp/gw']);
  assert.ok(!('ARCHIE_DISCORD_KEY' in gateway) && !('ARCHIE_DISCORD_FILE' in gateway) && !('ARCHIE_VAULT_KEY' in gateway));
  assert.equal(forApp('web', env, [], true).ARCHIE_GATEWAY_KEY, 'k2');
  assert.ok(!('ARCHIE_GATEWAY_KEY' in forApp('worker', env, [], true)), 'the worker cannot read the copy, so it does not get the key either');
  assert.equal(forApp('web', env, [], true).ARCHIE_DISCORD_KEY, 'k1');
  assert.equal(forApp('gateway', env, [], false).ARCHIE_DISCORD_KEY, 'k1', 'without separate users nothing changes');
});

test('both entrypoints (the image\'s and the hosted release) reach the one routine that makes the gateway folder and key, before root is given up and before any program starts', async () => {
  const { readFile } = await import('node:fs/promises');
  const release = await readFile(new URL('../deploy/release.js', import.meta.url), 'utf8');
  const start = await readFile(new URL('../deploy/start.js', import.meta.url), 'utf8');
  for (const [name, source] of [['release.js', release], ['start.js', start]]) {
    assert.match(source, /await prepare\(\{ env: process\.env \}\)/, `${name} prepares with the real environment, so what prepare sets reaches the programs`);
    assert.ok(source.indexOf('await prepare(') < source.indexOf('const service = start('), `${name}: before the programs start`);
  }
  assert.ok(!/ARCHIE_GATEWAY_KEY\s*=\s*randomBytes|ARCHIE_GATEWAY_DIR\s*\?\?=/.test(start), 'one place makes them (isolate.js), not the launcher block as well');
  const isolate = await readFile(new URL('../deploy/isolate.js', import.meta.url), 'utf8');
  assert.match(isolate, /env\.ARCHIE_GATEWAY_DIR = parent;\s*env\.ARCHIE_GATEWAY_KEY = randomBytes\(32\)/, 'fresh at every start, replacing anything set outside');
  assert.ok(!/rm\(/.test(isolate.slice(isolate.indexOf('async function preparePublication'))), 'nothing is cleared at a configured path: the parent is new');
});

test('the folder for the gateway\'s copy is only made under a path whose every folder is root\'s and cannot be changed by others', async () => {
  const { mkdtemp, symlink, mkdir, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { requireTrusted } = await import('../deploy/isolate.js');
  await assert.rejects(requireTrusted('relative/path'), /absolute/);
  await assert.rejects(requireTrusted('/proc/self/cwd'), { code: 'RUNTIME_FOLDER_LINK' }); // /proc/self is a link of the system's own
  const base = await mkdtemp(join(tmpdir(), 'trusted-'));
  try {
    await mkdir(join(base, 'real'));
    await symlink(join(base, 'real'), join(base, 'link'));
    await assert.rejects(requireTrusted(join(base, 'link')), /link or file|not root's|others can change/, 'a link on the way');
    await assert.rejects(requireTrusted(join(base, 'real')), { code: 'RUNTIME_FOLDER_OWNER', message: /not root's/ }, 'a folder of an ordinary user on the way (this test runs as one)');
  } finally { await rm(base, { recursive: true, force: true }); }
  if (process.getuid() !== 0) await assert.rejects(requireTrusted('/mnt/archil/home'), /./, 'the data disk and the home disk are not root\'s');
});

test('every refusal of the disk step has a word of its own that the day log can say, and the runbook lists it', async () => {
  const { readFile } = await import('node:fs/promises');
  const source = await readFile(new URL('../deploy/isolate.js', import.meta.url), 'utf8');
  const runbook = await readFile(new URL('../docs/operator-runbook.md', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /throw new Error\(/, 'without a word the log says only ERROR');
  const words = [...source.matchAll(/throw refuse\('([^']*)'/g)].map(([, word]) => word);
  assert.equal(words.length, 12);
  assert.equal(new Set(words).size, words.length);
  for (const word of words) {
    assert.match(word, /^[A-Z][A-Z0-9_]{1,40}$/); // what release.js lets through
    assert.ok(word !== 'ERROR' && runbook.includes(`\`${word}\``), word);
  }
});

test('own Discord apps off: with separate users no program is given the place or key of the copy; web and worker keep the vault, the gateway never has it', async () => {
  const all = { PATH: '/bin', ARCHIE_DISCORD_KEY: 'd', ARCHIE_DISCORD_FILE: 'df', ARCHIE_GATEWAY_DIR: '/run/x', ARCHIE_GATEWAY_KEY: 'gk' };
  for (const value of ['off', undefined, 'yes', '']) {
    const env = { ...all, ARCHIE_OWN_APPS: value };
    for (const name of ['gateway', 'web', 'worker']) {
      const got = forApp(name, env, [], true);
      assert.equal('ARCHIE_GATEWAY_DIR' in got || 'ARCHIE_GATEWAY_KEY' in got, false, `${name} ${value}`);
      assert.equal('ARCHIE_DISCORD_KEY' in got && 'ARCHIE_DISCORD_FILE' in got, name !== 'gateway', `${name} ${value}`);
      assert.equal('ARCHIE_DISCORD_KEY' in got || 'ARCHIE_DISCORD_FILE' in got, name !== 'gateway', `${name} ${value}`);
    }
  }
  const on = (name) => forApp(name, { ...all, ARCHIE_OWN_APPS: 'on' }, [], true);
  assert.equal(on('web').ARCHIE_GATEWAY_KEY, 'gk');
  assert.equal(on('gateway').ARCHIE_GATEWAY_KEY, 'gk');
  assert.equal(on('gateway').ARCHIE_OWN_APPS, 'on');
  assert.equal('ARCHIE_GATEWAY_KEY' in on('worker'), false);
  assert.equal('ARCHIE_DISCORD_KEY' in on('gateway'), false);
});

test('own Discord apps need both the release setting and the proof of separate users', async () => {
  const { ownAppsOn } = await import('@archie/core');
  assert.equal(ownAppsOn({ ARCHIE_OWN_APPS: 'on', ARCHIE_ISOLATED: 'proven' }), true);
  for (const env of [{}, { ARCHIE_OWN_APPS: 'on' }, { ARCHIE_ISOLATED: 'proven' }, { ARCHIE_OWN_APPS: 'off', ARCHIE_ISOLATED: 'proven' }, { ARCHIE_OWN_APPS: 'ON', ARCHIE_ISOLATED: 'proven' }, { ARCHIE_OWN_APPS: 'on', ARCHIE_ISOLATED: 'yes' }]) assert.equal(ownAppsOn(env), false, JSON.stringify(env));
});
