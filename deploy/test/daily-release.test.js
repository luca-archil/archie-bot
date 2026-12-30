import assert from 'node:assert/strict';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { access, chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { leftAsideCommand, releaseBackupsCommand } from '../archil-guard.js';
import { revision } from '../archil.js';
import { checkLive } from '../daily-check.js';
import { withAge } from '../release-backups.js';
import { backupLines, createDailyRelease, goQuestion, nextSettings, privateSettings, program } from '../daily-release.js';
import { withReleaseSettings } from '../live-settings.js';
import { preMigrationFolder, preMigrationMarkerKey } from '../pre-migration-backup.js';

const example = JSON.parse(await readFile(new URL('../live-settings.example.json', import.meta.url), 'utf8'));
const source = (c) => `ghcr.io/luca-archil/archie-bot/archie-host@sha256:${c.repeat(64)}`;
const name = (c) => `pre-${c.repeat(16)}`;
const temporary = async (t) => {
  const folder = await realpath(await mkdtemp(join(tmpdir(), 'archie-daily-')));
  t.after(() => rm(folder, { recursive: true, force: true }));
  return folder;
};

// ---- what a cut-off start left aside

const aside = (root) => execFileSync('sh', ['-c', leftAsideCommand(root)], { encoding: 'utf8' });
test('a backup left aside is seen, at either place, by a command that opens and names nothing', async (t) => {
  const root = await temporary(t);
  assert.equal(aside(root), 'listed\n', 'no backups folder yet');
  await mkdir(join(root, 'backups', name('1')), { recursive: true });
  await mkdir(join(root, 'backups', '.pending-abc'));
  assert.equal(aside(root), 'listed\n');
  await mkdir(join(root, 'backups', `.replaced-${name('1')}_x`));
  assert.equal(aside(root), 'aside\nlisted\n');
  await symlink('nowhere', join(root, 'backups', name('1'), '.replaced-retry'));
  assert.equal(aside(root), 'aside\naside\nlisted\n');
});

// ---- the backups that releases made

test('the backups with a dump are listed with their time and size, by a command that opens nothing and follows no link', async (t) => {
  const root = await temporary(t);
  const list = (slot) => execFileSync('sh', ['-c', releaseBackupsCommand(slot, root)], { encoding: 'utf8' });
  assert.equal(list('data') + list('backups'), 'listed\nlisted\n', 'nothing there yet');
  const put = async (path, text, seconds) => {
    await mkdir(join(root, path, '..'), { recursive: true });
    await writeFile(join(root, path), text, { mode: 0o000 });
    await utimes(join(root, path), seconds, seconds);
  };
  const one = `backups/${name('1')}`;
  await put(`${one}/database.dump`, '12345', 100);
  await put(`${one}/vault.json`, '12', 50);
  await put(`${one}/complete.json`, '{}', 950);
  await put(`${one}/retry/database.dump`, '123', 900);
  await put(`${one}/retry/complete.json`, '{}', 900);
  await put(`backups/${name('2')}/complete.json`, '{}', 100); // nothing was pending: no dump
  await put('backups/.pending-aB3dE6/database.dump', '1234', 200);
  for (const odd of [`${name('3')}\nlisted`, `${name('3')}0`, 'pre-abc', '.pending-toolong']) await put(`backups/${odd}/database.dump`, '1', 100);
  await symlink(join(root, one), join(root, 'backups', name('4')));
  await mkdir(join(root, 'backups', name('5')));
  await symlink(join(root, one, 'database.dump'), join(root, 'backups', name('5'), 'database.dump'));
  await put('2026-12-01T10-20-30-456Z/database.dump', '123456', 300);
  assert.equal(list('data'), `${name('1')} whole 900 10\n.pending-aB3dE6 partial 200 4\nlisted\n`, 'as old as its newest dump');
  assert.equal(list('backups'), '2026-12-01T10-20-30-456Z partial 300 6\nlisted\n', 'a copy that was cut off has no marker');
});

const DAY = 86_400_000;
const NOW = Date.parse('2026-12-24T10:00:00Z');
const aged = (one, days, whole = true) => ({ name: one, whole, at: NOW - days * DAY, bytes: 1_500_000 });
test('a backup is overdue after 7 days, but never the newest whole one or the live release\'s', () => {
  const overdue = (list, liveFolder) => withAge(list, { now: NOW, liveFolder }).filter((one) => one.overdue).map((one) => one.name);
  assert.deepEqual(overdue([aged(name('3'), 6.9), aged(name('2'), 7.1), aged(name('1'), 30)]), [name('1'), name('2')]);
  assert.deepEqual(overdue([aged(name('2'), 20), aged(name('1'), 30)]), [name('1')], 'the newest stays, however old');
  assert.deepEqual(overdue([aged(name('2'), 20), aged(name('1'), 30)], name('1')), []);
  assert.deepEqual(overdue([aged('.pending-aB3dE6', 10, false), aged(name('2'), 1, false), aged(name('1'), 30)]), ['.pending-aB3dE6'], 'one that is not whole never takes the place of the newest whole one');
  assert.deepEqual(overdue([aged(name('2'), 10, false), aged(name('1'), 30, false)]), [name('1')]);
  assert.deepEqual(overdue([]), []);
});

test('the runner is told what there is, and by name what is too old, but not what to delete', () => {
  const lines = backupLines({ data: withAge([aged(name('1'), 30), aged(name('2'), 1)], { now: NOW }), backups: null }).join('\n');
  assert.match(lines, /live's data disk: 2, 3\.0 MB, the oldest from 2026-11-24\./);
  assert.match(lines, new RegExp(`WARNING: 1 of them is older than 7 days.*\\n  ${name('1')} \\(2026-11-24, 1\\.5 MB\\)\\n.*two sign-offs.*make sure that the newest one it takes stays`));
  assert.ok(!lines.includes(name('2')));
  assert.match(lines, /backups disk could not be listed/);
  // The older copy may be the only one that restore takes, and the newer one refused: the list can't tell, so it says so and advises nothing.
  const copies = backupLines({ data: [], backups: withAge([aged('2026-12-10T10-00-00-000Z', 14), aged('2026-12-11T10-00-00-000Z', 13)], { now: NOW }) }).join('\n');
  assert.match(copies, /2026-12-10T10-00-00-000Z .*\nOne that is still here after the update needs a clean-up.*This list can't tell which backups restore takes:/);
  assert.doesNotMatch(copies, /would remove|should remove/);
  assert.deepEqual(backupLines({ data: [], backups: [] }), ['Release backups on live\'s data disk: 0.', 'Release backups on the backups disk: 0.']);
});

// ---- the look at live

function lookAt(changes = {}) {
  const raw = JSON.stringify(example);
  const image = example.env.ARCHIE_SANDBOX_IMAGE_ID;
  const cfg = withReleaseSettings({ mode: 'live', deployment: 'live', region: 'aws-us-west-2', keeper: false, apiKey: 'fake-operator-key', sealKey: randomBytes(32).toString('base64'),
    backupKey: randomBytes(32).toString('base64'), source: source('b'), env: { ARCHIE_SANDBOX_IMAGE_ID: image, ARCHIE_GATE_PASSED_IMAGE_ID: image }, migrationPolicy: 'backward-compatible', peopleOwner: 'slack:UOWNER' }, raw);
  const state = { image: 'img-old', source: source('a'), database: 'db-1', data: 'disk-1', backups: 'disk-2', app: 'app-1', configured: true, keyAbsence: 'absent',
    programLogins: 'img-old', namedReads: 'img-old', settingsRevision: cfg.releaseRevision, settingsDigest: cfg.releaseSettings, ...changes.state };
  const app = { status: 'running', imageId: 'img-old', hostname: 'app.fixture.example', command: ['node', 'deploy/release.js', 'start', revision('img-old', 'app')], ...changes.app };
  // Only what the look may use: any other call, a write above all, is not there and fails the test.
  const deployment = {
    async getService() { return app; },
    async getDatabase() { return { connectionString: 'postgres://stand-in' }; },
    async backupLeftAside(id) { assert.equal(id, 'disk-1'); return changes.aside ?? false; },
    async listReleaseBackups(slot, id) {
      assert.equal(id, { data: 'disk-1', backups: 'disk-2' }[slot]);
      if (slot === 'backups' && !changes.copies) throw new Error('no answer');
      if (slot === 'backups') return changes.copies;
      return [aged(name('9'), 1), aged(preMigrationFolder(revision('img-old', 'app')), 9), aged(name('8'), 8)];
    },
    async getDisk(slot) {
      assert.equal(slot, 'data');
      return { async getObject(path) {
        assert.equal(path, preMigrationMarkerKey(revision('img-old', 'app')));
        if (changes.marker === null) throw Object.assign(new Error('no'), { status: 404 });
        return Buffer.from(changes.marker ?? JSON.stringify({ release: revision('img-old', 'app') }));
      } };
    },
  };
  const record = { entries: {}, read: async () => structuredClone(state), write: () => assert.fail('the look wrote the record') };
  const look = () => checkLive({ guard: { deployment }, record, cfg, state }, {
    from: source('a'), commit: 'c'.repeat(40), recordFile: '/private/record.json', checkImage: async () => {},
    fetchHealth: async () => new Response(JSON.stringify({ ok: true }), { headers: { 'x-archie-release': changes.serving ?? revision('img-old', 'app') } }),
    logins: { applied: async () => changes.applied ?? ['001', '002'] }, migrations: async () => ['001', '002', '003'].map((version) => ({ version })), now: () => NOW });
  return { look, cfg };
}

test('the look at live says what the update will do, and gives its fingerprint, without a write', async () => {
  const check = await lookAt().look();
  assert.deepEqual([check.pending, check.applied, check.lastApplied, check.uncopied], [['003'], 2, '002', false]);
  assert.match(check.updateFingerprint, /^[a-f0-9]{64}$/);
  // A list that could not be read stops no release.
  assert.deepEqual([check.releaseBackups.data.map(({ overdue }) => overdue), check.releaseBackups.backups], [[false, true, false], null]);
  const copies = [aged('2026-12-16T10-00-00-000Z', 8), aged('2026-12-23T10-00-00-000Z', 1)];
  assert.deepEqual((await lookAt({ copies }).look()).releaseBackups.backups.map(({ overdue }) => overdue), [true, false]);
  assert.equal((await lookAt({ copies: [null] }).look()).releaseBackups.backups, null);
});

test('the look refuses when live is not as recorded, a backup could go, or the update would be refused later', async () => {
  for (const [changes, why] of [
    [{ state: { pending: 'app' } }, /not finished/],
    [{ state: { replacementImage: 'img-x' } }, /not finished/],
    [{ state: { source: source('d') } }, /another image/],
    [{ state: { source: source('d') } }, /prepare/],
    [{ state: { settingsRevision: 9 } }, /higher revision/],
    [{ state: { settingsDigest: 'e'.repeat(64) } }, /higher revision/],
    [{ app: { imageId: 'img-other' } }, /record says/],
    [{ serving: 'f'.repeat(64) }, /not healthy/],
    [{ applied: ['001', '999'] }, /does not know/],
    [{ applied: [] }, /does not know/],
    [{ aside: true }, /clean-up of its own/],
    [{ marker: null }, /no backup marker of its own/],
    [{ marker: '{' }, /no backup marker of its own/],
    [{ marker: JSON.stringify({ release: 'f'.repeat(64) }) }, /no backup marker of its own/],
  ]) await assert.rejects(lookAt(changes).look(), why, JSON.stringify(changes));
});

// ---- the settings, the question

test('a changed setting gets a higher revision, and nothing outside the release settings can be set', () => {
  assert.deepEqual(nextSettings(example, []), { settings: example, changed: [] });
  const { settings, changed } = nextSettings(example, ['ARCHIE_DB_POOL_MAX=12']);
  assert.deepEqual([settings.revision, settings.env.ARCHIE_DB_POOL_MAX, changed], [2, '12', [{ name: 'ARCHIE_DB_POOL_MAX', from: '10', to: '12' }]]);
  assert.throws(() => nextSettings(example, ['ARCHIL_API_KEY=x']), /for a name in the release settings/);
  assert.throws(() => nextSettings(example, ['ARCHIE_SEPARATE_USERS=maybe']), /do not fit/);
});

const checkOf = (commit, more = {}) => ({ commit, source: source('b'), from: source('a'), liveImage: 'img-old', applied: 2, lastApplied: '002', pending: [], uncopied: false, releaseBackups: { data: [], backups: [] },
  updateFingerprint: '5'.repeat(64), ...more });
test('the question comes first and alone, and says that no earlier backup goes', () => {
  const text = goQuestion({ release: { changes: ['One (#1)'], changed: [], foreign: ['web/x.js'] }, check: checkOf('c'.repeat(40), { pending: ['003'] }), bots: 'Bots: memory 3 of 4.' });
  const [question, details] = text.split('\n---\n');
  assert.equal(question, 'OK to update the live archie to today\'s release, with 1 change and 1 database migration?');
  for (const part of ['- One (#1)', 'Migrations 003', 'deletes the backups that releases made more than 7 days ago', 'web/x.js', '- Bots: memory 3 of 4.', '5'.repeat(12)]) assert.ok(details.includes(part), part);
});

test('a stop names its reason and never an address or a path of the private files', async (t) => {
  const folder = await temporary(t);
  await writeFile(join(folder, 'release.json'), JSON.stringify({ checkout: folder, record: join(folder, 'record.json') }));
  for (const args of [['ready', join(folder, 'nowhere')], ['check', folder], ['prepare', 'a']]) {
    const { status, stdout, stderr } = spawnSync(process.execPath, [fileURLToPath(new URL('../daily-release.js', import.meta.url)), ...args], { encoding: 'utf8', env: { PATH: process.env.PATH } });
    assert.equal(status, 1);
    assert.match(args[0] === 'check' ? stdout : stderr, args[0] === 'check' ? /^REFUSED Something did not answer/ : /^STOPPED: (Something|Use: prepare)/);
    assert.ok(!(stdout + stderr).includes(folder));
  }
});

// ---- the whole command, on real git repositories; GitHub, the registry, npm and the look are stand-ins

async function daily(t, { liveRevision = example } = {}) {
  const folder = await temporary(t);
  const at = (...path) => join(folder, ...path);
  const env = { PATH: process.env.PATH, HOME: folder, GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'F', GIT_AUTHOR_EMAIL: 'f@example.invalid', GIT_COMMITTER_NAME: 'F', GIT_COMMITTER_EMAIL: 'f@example.invalid' };
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  await mkdir(at('origin.git')); git(at('origin.git'), 'init', '--quiet', '--bare', '-b', 'main');
  await mkdir(at('wt'));
  git(folder, 'clone', '--quiet', at('origin.git'), at('wt/runner'));
  const runner = at('wt/runner');
  const commit = async (file, text, message) => { await mkdir(join(runner, 'deploy'), { recursive: true }); await writeFile(join(runner, file), text); git(runner, 'add', '.'); git(runner, 'commit', '--quiet', '-m', message); return git(runner, 'rev-parse', 'HEAD'); };
  git(runner, 'checkout', '--quiet', '-B', 'main');
  await commit('a', '1', 'First');
  git(runner, 'push', '--quiet', 'origin', 'main');
  git(runner, 'checkout', '--quiet', '-b', 'release/daily-2026-12-24a');
  const live = await commit('deploy/live-settings.json', JSON.stringify(liveRevision), 'Release settings');
  git(runner, 'push', '--quiet', 'origin', 'release/daily-2026-12-24a');
  git(runner, 'checkout', '--quiet', 'main');
  const merge = async (text, message) => { await commit('a', text, message); git(runner, 'push', '--quiet', 'origin', 'main'); };

  const manifest = (sha) => `image of ${sha}`;
  const digest = (sha) => `ghcr.io/luca-archil/archie-bot/archie-host@sha256:${createHash('sha256').update(manifest(sha)).digest('hex')}`;
  await mkdir(at('private'), { mode: 0o700 });
  const settings = at('private/settings.json');
  await writeFile(settings, JSON.stringify({ mode: 'live', apiKey: 'fake-private-key', source: digest(live) }), { mode: 0o600 });
  const f = { at, git, runner, live, merge, digest, settings, record: at('private/record.json'), folder: at('release1'), said: [], ran: [], conclusion: 'success', npmFails: 1, unfinished: 0, look: {}, bots: { checked: true, line: 'Bots: all well.' } };
  const run = async (file, args, { cwd, env: given, limitMs } = {}) => {
    f.ran.push([file, ...args]);
    if (args[0]?.endsWith('deploy/bot-check.js')) { assert.ok(limitMs > 0); f.botEnv = given; if (!f.bots) throw new Error('bots'); await writeFile(args[1], JSON.stringify(f.bots)); return ''; }
    if (file === 'git') return new Promise((done, failed) => { execFile('git', args, { cwd, env, encoding: 'utf8' }, (error, stdout) => (error ? failed(error) : done(stdout.trim()))); });
    if (file === 'gh' && f.unfinished-- > 0) return Promise.resolve(JSON.stringify({ check_runs: [{ name: 'test', status: 'completed', conclusion: 'success' }, { name: 'image', status: 'in_progress', conclusion: null }] }));
    if (file === 'gh') return Promise.resolve(JSON.stringify({ check_runs: ['test', 'e2e', 'image', 'publish'].map((one) => ({ name: one, status: 'completed', conclusion: one === 'publish' ? f.conclusion : 'success' })) }));
    if (file === 'npm') return f.npmFails-- > 0 ? Promise.reject(new Error('npm')) : Promise.resolve('');
    const release = git(cwd, 'rev-parse', 'HEAD');
    return Promise.resolve(JSON.stringify(checkOf(release, { source: digest(release), ...f.look })));
  };
  const fetchImpl = async (url) => {
    const { pathname } = new URL(url);
    if (pathname === '/token') return Response.json({ token: 'pull' });
    return new Response(manifest(pathname.split('/').at(-1)));
  };
  f.daily = createDailyRelease({ root: runner, run, fetchImpl, now: () => new Date('2026-12-24T10:00:00Z'), wait: async () => {}, say: (text) => f.said.push(text) });
  f.prepare = (...sets) => f.daily.prepare(settings, f.record, f.folder, sets);
  f.file = (one) => readFile(join(f.folder, one), 'utf8');
  return f;
}

test('prepare makes the release from main, waits for its checks and writes the question; run again it goes on with the same one', async (t) => {
  const f = await daily(t);
  await f.merge('2', 'Second (#2)');
  f.conclusion = 'failure';
  await assert.rejects(f.prepare(), /"publish" did not pass/);
  f.conclusion = 'success';
  await f.prepare();
  const release = JSON.parse(await f.file('release.json'));
  assert.deepEqual([release.branch, release.changes, release.changed, release.foreign], ['release/daily-2026-12-24b', ['Second (#2)'], [], []]);
  assert.equal(f.git(f.at('origin.git'), 'rev-parse', release.branch), release.commit);
  assert.equal(f.git(f.runner, 'rev-parse', `${release.commit}^`), f.git(f.runner, 'rev-parse', 'origin/main'));
  assert.equal(f.git(f.runner, 'rev-parse', `${release.commit}:deploy/live-settings.json`), f.git(f.runner, 'rev-parse', `${f.live}:deploy/live-settings.json`), 'the settings file, byte for byte');
  const settings = JSON.parse(await f.file('settings.json'));
  assert.deepEqual(settings, { mode: 'live', apiKey: 'fake-private-key', source: f.digest(release.commit) });
  assert.equal((await stat(join(f.folder, 'settings.json'))).mode & 0o777, 0o600);
  assert.equal((await stat(f.folder)).mode & 0o777, 0o700);
  assert.match(await f.file('go-question.md'), /^OK to update the live archie.* 1 change\?\n---\n/);
  const after = await f.file('after-the-go.txt');
  assert.ok(after.indexOf('daily-release.js ready') < after.indexOf(`archil-cli.js update`) && after.includes(`--confirm ${'5'.repeat(64)}`));
  assert.ok(!after.includes('copy-backups'));
  // The one thing it sends: the new branch. No operator command, and the private key nowhere but in the settings.
  assert.deepEqual([...new Set(f.ran.filter((c) => c.includes('push')).map((c) => c.at(-1)))], [`${release.commit}:refs/heads/${release.branch}`]);
  assert.ok(!f.ran.some((c) => c.some((a) => a.includes('archil-cli'))));
  for (const text of [f.said.join('\n'), JSON.stringify(f.ran), await f.file('go-question.md'), await f.file('release.json'), after]) assert.ok(!text.includes('fake-private-key'));
  await assert.rejects(f.prepare('ARCHIE_DB_POOL_MAX=12'), /Use a new folder/);
});

test('what the bots did is in the question and never stops the release; it is tried again only while it is not known', async (t) => {
  const f = await daily(t);
  await f.merge('2', 'Second');
  process.env.FAKE_API_KEY = 'fake-operator-key';
  t.after(() => delete process.env.FAKE_API_KEY);
  const tries = () => f.ran.filter((c) => c[1]?.endsWith('deploy/bot-check.js')).length;
  const asked = async (line, n) => { await f.prepare(); assert.ok((await f.file('go-question.md')).includes(`\n- ${line}\n`), line); assert.ok(f.said.at(-1).includes(line)); assert.equal(tries(), n); };
  f.bots = null;
  await asked('Bots: not checked (the check did not finish).', 1);
  assert.ok(f.botEnv.PATH && !('FAKE_API_KEY' in f.botEnv), 'without the operator\'s keys');
  f.bots = { checked: false, line: 'Bots: not checked (Claude is not signed in on this machine).' };
  await asked(f.bots.line, 2);
  f.bots = { checked: true, line: 'Bots: memory 1 of 4.' };
  await asked(f.bots.line, 3);
  f.bots = null;
  await asked('Bots: memory 1 of 4.', 3);
});

test('the bots are tried only from the checkout as it was made, and a result counts only for its commit', async (t) => {
  const f = await daily(t);
  await f.merge('2', 'Second');
  const tries = () => f.ran.filter((c) => c[1]?.endsWith('deploy/bot-check.js')).length;
  f.bots = null;
  await f.prepare();
  const { checkout, commit } = JSON.parse(await f.file('release.json'));
  f.bots = { checked: true, line: 'Bots: from a changed checkout.' };
  await writeFile(join(checkout, 'a'), 'changed');
  await assert.rejects(f.prepare(), /not as it was made/);
  assert.equal(tries(), 1);
  f.git(checkout, 'checkout', '--quiet', '--', 'a');
  await writeFile(join(f.folder, 'bots.json'), JSON.stringify({ commit: '0'.repeat(40), ...f.bots })); // of another commit
  f.bots = { checked: true, line: 'Bots: of this one.' };
  await f.prepare();
  assert.match(await f.file('go-question.md'), /Bots: of this one\./);
  assert.equal(JSON.parse(await f.file('bots.json')).commit, commit);
});

test('a program with a limit ends there, with everything it started', { timeout: 20_000 }, async (t) => {
  const file = join(await temporary(t), 'pid');
  await assert.rejects(program('sh', ['-c', `sleep 300 & echo $! > '${file}'; wait`], { limitMs: 1000 }), /took too long/);
  const pid = Number(await readFile(file, 'utf8'));
  const runs = async () => { try { return !/^State:\s+Z/m.test(await readFile(`/proc/${pid}/status`, 'utf8')); } catch { return false; } };
  for (let n = 0; n < 50 && await runs(); n++) await new Promise((r) => setTimeout(r, 100));
  assert.equal(await runs(), false);
  await assert.rejects(program('sh', ['-c', 'exit 3'], { limitMs: 5000 }), /failed/);
  assert.equal(await program('true', [], { limitMs: 5000 }), '');
});

test('prepare says every minute what it still waits for', async (t) => {
  const f = await daily(t);
  await f.merge('2', 'Second');
  f.unfinished = 7;
  await f.prepare();
  assert.deepEqual(f.said.filter((line) => line.startsWith('Still')), ['Still waiting for image', 'Still waiting for image']);
});

test('prepare raises the settings revision for a change, and stops when there is nothing to release', async (t) => {
  const f = await daily(t);
  await assert.rejects(f.prepare(), /Nothing to release/);
  // The private settings repeat it, and hold secrets beside it.
  const own = { ...JSON.parse(await readFile(f.settings, 'utf8')), env: { ARCHIE_DB_POOL_MAX: '10', SLACK_BOT_TOKEN: 'fake-token' } };
  await writeFile(f.settings, JSON.stringify(own));
  await f.prepare('ARCHIE_DB_POOL_MAX=12');
  const { commit } = JSON.parse(await f.file('release.json'));
  const settings = JSON.parse(f.git(f.runner, 'show', `${commit}:deploy/live-settings.json`));
  assert.deepEqual([settings.revision, settings.env.ARCHIE_DB_POOL_MAX], [2, '12']);
  assert.match(await f.file('go-question.md'), /ARCHIE_DB_POOL_MAX: from 10 to 12/);
  assert.deepEqual(JSON.parse(await f.file('settings.json')), { ...own, source: f.digest(commit), env: { ...own.env, ARCHIE_DB_POOL_MAX: '12' } });
  assert.deepEqual(JSON.parse(await readFile(f.settings, 'utf8')), own, 'the runner\'s own file stays');
});

test('only what --set changed is changed in the private settings, and only from the live value: any other difference is still refused', () => {
  const live = { version: 1, revision: 1, env: { ...example.env, ARCHIE_DB_POOL_MAX: '10' } };
  const { settings: next, changed } = nextSettings(live, ['ARCHIE_DB_POOL_MAX=12']);
  const prepared = (env) => privateSettings({ mode: 'live', source: 'old', env }, 'new', changed);
  const fits = (cfg) => withReleaseSettings(cfg, JSON.stringify(next)).env.ARCHIE_DB_POOL_MAX;
  assert.equal(fits(prepared({ ARCHIE_DB_POOL_MAX: '10', OTHER: 'x' })), '12');
  assert.deepEqual(prepared({ OTHER: 'x' }), { mode: 'live', source: 'new', env: { OTHER: 'x' } }, 'nothing is added');
  for (const env of [{ ARCHIE_DB_POOL_MAX: '11' }, { ARCHIE_DB_POOL_MAX: '10', ARCHIE_OWN_APPS: 'neither' }]) assert.throws(() => fits(prepared(env)), { reason: 'RELEASE_SETTINGS_MISMATCH' });
  assert.deepEqual(privateSettings({ source: 'old' }, 'new', changed), { source: 'new' });
});

test('prepare does not guess which release is live', async (t) => {
  const f = await daily(t);
  await f.merge('2', 'Second');
  await writeFile(f.settings, JSON.stringify({ source: source('0') }), { mode: 0o600 });
  await assert.rejects(f.prepare(), /No release branch has the image/);
  await assert.rejects(access(join(f.folder, 'release.json')));
});

test('ready refuses when anything moved since the go was asked for', async (t) => {
  const f = await daily(t);
  await f.merge('2', 'Second');
  f.look = { uncopied: true };
  await f.prepare();
  assert.match(f.said.at(-1), /copy-backups/);
  f.look = { releaseBackups: { data: [{ ...aged(name('1'), 8), overdue: true }], backups: null } }; // copied since, or one got older: the go still counts
  await f.daily.ready(f.folder);
  assert.match(f.said.at(-1), /^READY/);
  for (const moved of [{ updateFingerprint: '7'.repeat(64) }, { pending: ['003'] }, { liveImage: 'img-other' }]) {
    f.look = moved;
    await assert.rejects(f.daily.ready(f.folder), /Something moved/);
  }
  await f.prepare();
  assert.match(f.said.at(-1), /ANOTHER ONE THAN LAST TIME/);
});

test('the release folder is private, no link and outside every checkout', async (t) => {
  const f = await daily(t);
  await f.merge('2', 'Second');
  await mkdir(f.at('open'), { mode: 0o755 });
  await mkdir(f.at('mine'), { mode: 0o700 });
  await symlink(f.at('mine'), f.at('linked'));
  for (const [where, why] of [['open', /private/], ['linked', /folder of your own/], ['wt/runner/out', /outside every checkout/]]) await assert.rejects(f.daily.prepare(f.settings, f.record, f.at(where)), why);
  assert.deepEqual(await readdir(f.at('mine')), []);
  const odd = f.at('wt/two\nlines');
  f.git(f.runner, 'worktree', 'add', '--quiet', '--detach', odd);
  await assert.rejects(f.daily.prepare(f.settings, f.record, join(odd, 'out')), /outside every checkout/);
  // Others could put another folder in its place, however private it is itself.
  await mkdir(f.at('shared/mine'), { recursive: true, mode: 0o700 });
  await chmod(f.at('shared'), 0o777);
  await assert.rejects(f.daily.prepare(f.settings, f.record, f.at('shared/mine')), /Other users can change .*shared:/);
  assert.deepEqual(await readdir(f.at('shared/mine')), []);
  // The folder that the release's own checkout would get, or one inside it: Git would take an empty one.
  await f.prepare();
  const { checkout, branch } = JSON.parse(await f.file('release.json'));
  f.git(f.runner, 'worktree', 'remove', '--force', checkout);
  f.git(f.runner, 'push', '--quiet', 'origin', '--delete', branch);
  f.git(f.runner, 'branch', '-D', branch);
  f.ran.length = 0;
  for (const where of [checkout, join(checkout, 'private')]) {
    await assert.rejects(f.daily.prepare(f.settings, f.record, where), /is there already/);
    assert.ok(!(await readdir(checkout)).includes('settings.json'));
    await rm(checkout, { recursive: true });
  }
  assert.ok(!f.ran.some((one) => one.includes('push')));
});

test('the look, which gets the keys, runs only from the checkout as it was made, and npm runs no package\'s scripts', async (t) => {
  const f = await daily(t);
  await f.merge('2', 'Second');
  await f.prepare();
  const installs = f.ran.filter(([file]) => file === 'npm');
  assert.ok(installs.length && installs.every((args) => args.includes('--ignore-scripts')));
  const { checkout } = JSON.parse(await f.file('release.json'));
  const looks = () => f.ran.filter(([file]) => file === process.execPath).length;
  const before = looks();
  await writeFile(join(checkout, 'a'), 'changed');
  await assert.rejects(f.daily.ready(f.folder), /not as it was made/);
  f.git(checkout, 'commit', '--quiet', '-am', 'Another');
  await assert.rejects(f.daily.ready(f.folder), /not as it was made/);
  f.git(checkout, 'reset', '--quiet', '--hard', 'HEAD^');
  for (const mode of [0o777, 0o1777]) {
    await chmod(checkout, mode);
    await assert.rejects(f.daily.ready(f.folder), /Other users can change/);
  }
  await chmod(checkout, 0o755);
  // The same checkout, reached through a link in a folder that others can write to.
  const release = await f.file('release.json');
  await symlink(f.at('wt'), f.at('shared-link'));
  await writeFile(join(f.folder, 'release.json'), release.replace(f.at('wt/'), f.at('shared-link/')));
  const ran = f.ran.length;
  await assert.rejects(f.daily.ready(f.folder), /goes through a link/);
  assert.ok(!f.ran.slice(ran).some((args) => args.some((arg) => arg.includes('shared-link'))), 'nothing ran through it');
  await assert.rejects(f.prepare(), /goes through a link/);
  assert.ok(!f.ran.slice(ran).some(([file]) => file === 'npm'));
  await writeFile(join(f.folder, 'release.json'), release);
  assert.equal(looks(), before);
  await f.daily.ready(f.folder);
});

test('no package of ours needs an install script, which the release skips', async () => {
  const { packages } = JSON.parse(await readFile(new URL('../../package-lock.json', import.meta.url), 'utf8'));
  assert.deepEqual(Object.keys(packages).filter((name) => packages[name].hasInstallScript), []);
});

test('every check the release waits for is a job on pushes, and a pull request has no publishing job', async () => {
  const read = (path) => readFile(new URL(`../../${path}`, import.meta.url), 'utf8');
  const [release, tests, image, publish] = await Promise.all(['deploy/daily-release.js', '.github/workflows/ci.yml', '.github/workflows/archil-image.yml', '.github/workflows/archil-publish.yml'].map(read));
  const jobs = (workflow) => [...workflow.split(/^jobs:$/m)[1].matchAll(/^ {2}([a-z0-9-]+):$/gm)].map(([, name]) => name);
  const events = (workflow) => [...workflow.split(/^on:$/m)[1].split(/^\S/m)[0].matchAll(/^ {2}([a-z_]+):/gm)].map(([, name]) => name);
  const waits = JSON.parse(/^const CHECKS = (\[.*?\])/m.exec(release)[1].replaceAll('\'', '"'));
  // A job that calls another workflow gives that one's checks a longer name, so it doesn't count.
  const onPush = [tests, publish].flatMap(jobs).filter((name) => name !== 'build');
  assert.deepEqual(waits.filter((name) => !onPush.includes(name)), []);
  assert.deepEqual([events(publish), events(image)], [['push'], ['pull_request', 'workflow_call']]);
  assert.deepEqual(jobs(image), ['image']);
});
