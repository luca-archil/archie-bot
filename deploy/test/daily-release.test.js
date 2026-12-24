import assert from 'node:assert/strict';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { access, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { listBackupsCommand } from '../archil-guard.js';
import { revision } from '../archil.js';
import { createMaintenance } from '../archil-maintenance.js';
import { backupsToDelete, checkLive } from '../daily-check.js';
import { createDailyRelease, deletionCode, goQuestion, nextSettings, signedOff } from '../daily-release.js';
import { withReleaseSettings } from '../live-settings.js';
import { preMigrationBackup } from '../pre-migration-backup.js';

const example = JSON.parse(await readFile(new URL('../live-settings.example.json', import.meta.url), 'utf8'));
const source = (c) => `ghcr.io/luca-archil/archie-bot/archie-host@sha256:${c.repeat(64)}`;
const name = (c) => `pre-${c.repeat(16)}`;
const temporary = async (t) => {
  const folder = await realpath(await mkdtemp(join(tmpdir(), 'archie-daily-')));
  t.after(() => rm(folder, { recursive: true, force: true }));
  return folder;
};

// ---- what the start will delete

const listing = (root) => execFileSync('sh', ['-c', listBackupsCommand(root)], { encoding: 'utf8' }).split('\n').filter(Boolean).slice(0, -1);
const reads = (root) => ({ getObject: (key) => readFile(join(root, key)).catch((error) => { throw Object.assign(error, { status: error.code === 'ENOENT' ? 404 : 500 }); }) });
const DUMP = Buffer.from('PGDMP');
async function backup(root, folder, { dump = true, at, retry }) {
  const put = async (path, createdAt) => {
    await mkdir(path, { recursive: true });
    if (dump) await writeFile(join(path, 'database.dump'), DUMP);
    await writeFile(join(path, 'complete.json'), JSON.stringify({ release: folder.slice(4).repeat(4), dump, dumpBytes: dump ? 5 : 0, vault: false, createdAt }));
  };
  await put(join(root, 'backups', folder), at);
  if (retry) await put(join(root, 'backups', folder, 'retry'), retry);
}
const day = (n) => `2026-12-${String(n).padStart(2, '0')}T01:02:03.004Z`;
/** The new image's own start, on a stand-in database. */
const start = (root, takesDump) => preMigrationBackup({ databaseUrl: 'postgres://stand-in', dataPath: root, release: '9'.repeat(64), clock: () => Date.parse(day(20)), log: () => {},
  connect: async () => ({ close: async () => {} }), appliedVersions: async () => ['001'], listMigrations: async () => ['001', ...(takesDump ? ['002'] : [])].map((version) => ({ version })),
  capture: async ({ output }) => { const out = output(); await new Promise((done, failed) => { out.on('error', failed); out.end(DUMP, done); }); return null; } });
const foresee = (root, takesDump = true) => backupsToDelete(listing(root), { own: reads(root), takesDump, now: Date.parse(day(20)) });

for (const takesDump of [true, false]) {
  test(`the foreseen deletions are those of the real start, when it takes ${takesDump ? 'a dump' : 'no dump'}`, async (t) => {
    const root = await temporary(t);
    await backup(root, name('1'), { at: day(1), retry: day(9) }); // its retry makes it the newest with a dump
    await backup(root, name('2'), { at: day(2) });
    await backup(root, name('3'), { at: day(3) });
    for (const n of [4, 5, 6]) await backup(root, name(String(n)), { at: day(n), dump: false });
    await mkdir(join(root, 'backups', name('7'))); // a start that failed before its backup
    await writeFile(join(root, 'backups', name('7'), 'failed.json'), '{}');
    await mkdir(join(root, 'backups', '.pending-abc'));
    await mkdir(join(root, 'backups', 'somebody else\'s'));
    await symlink(join(root, 'backups', name('2')), join(root, 'backups', name('8')));
    const lines = listing(root);
    assert.ok(lines.includes('other') && !lines.some((line) => line.includes('somebody')));
    const foreseen = await foresee(root, takesDump);
    const before = await readdir(join(root, 'backups'));
    await start(root, takesDump);
    const after = await readdir(join(root, 'backups'));
    assert.deepEqual(foreseen.map(({ folder }) => folder).sort(), before.filter((one) => !after.includes(one)).sort());
    assert.ok(foreseen.length >= 4);
    if (takesDump) assert.deepEqual(foreseen.find(({ folder }) => folder === name('2')).backups, [{ at: day(2), path: name('2'), vault: false, bytes: 5 }]);
  });
}

test('what a cut-off start left aside stops the release: the next start would delete it or put it back', async (t) => {
  const root = await temporary(t);
  await backup(root, name('1'), { at: day(1) });
  assert.deepEqual(await foresee(root), []);
  await backup(root, `.replaced-${name('1')}`, { at: day(2) });
  await assert.rejects(foresee(root), /clean-up of its own/);
  await start(root, true);
  assert.ok(!(await readdir(join(root, 'backups'))).includes(`.replaced-${name('1')}`), 'the real start did delete it');
});

test('a folder that would go but is not a whole backup stops the release; the listing opens and follows nothing', async (t) => {
  const outside = await temporary(t);
  await writeFile(join(outside, 'complete.json'), 'private-elsewhere');
  await writeFile(join(outside, 'secret-name'), 'x');
  const cases = {
    'a dump with no marker': (at) => writeFile(join(at, 'database.dump'), DUMP),
    'a dump with a marker that cannot be read': async (at) => { await writeFile(join(at, 'database.dump'), DUMP); await writeFile(join(at, 'complete.json'), '{'); },
    'a dump that its marker denies': async (at) => { await writeFile(join(at, 'database.dump'), DUMP); await writeFile(join(at, 'complete.json'), JSON.stringify({ dump: false, createdAt: day(1) })); },
    'an unknown file': (at) => writeFile(join(at, 'notes'), 'x'),
    'a linked marker': (at) => symlink(join(outside, 'complete.json'), join(at, 'complete.json')),
    'a linked retry folder': (at) => symlink(outside, join(at, 'retry')),
    'a dump in retry with no marker': async (at) => { await mkdir(join(at, 'retry')); await writeFile(join(at, 'retry/database.dump'), DUMP); },
  };
  for (const [what, make] of Object.entries(cases)) {
    const root = await temporary(t);
    const at = join(root, 'backups', name('1'));
    await mkdir(at, { recursive: true });
    await make(at);
    for (const n of [2, 3, 4]) await backup(root, name(String(n)), { at: day(n), dump: false }); // so that a marked one without a dump goes, too
    assert.ok(!/private-elsewhere|secret-name|notes/.test(listing(root).join('\n')), what);
    await assert.rejects(foresee(root), /not a whole backup/, what);
  }
});

test('a backup without a sure time stops the release', async () => {
  const markers = {};
  const see = (all) => {
    all.forEach((marker, n) => { markers[`backups/${name(String(n))}/complete.json`] = Buffer.from(JSON.stringify(marker)); });
    return backupsToDelete(all.flatMap((_, n) => [`folder ${name(String(n))}`, `has ${name(String(n))} complete.json`]), { own: { getObject: async (key) => markers[key] }, takesDump: true, now: Date.parse(day(20)) });
  };
  assert.deepEqual(await see([{ dump: false, createdAt: day(1) }]), []);
  await assert.rejects(see([{ dump: false, createdAt: new Date(Date.parse(day(20)) - 60_000).toISOString() }]), /ten minutes/);
  await assert.rejects(see([{ dump: false }]), /no time/);
  await assert.rejects(see([{ dump: false, createdAt: day(1) }, { dump: false, createdAt: day(1) }]), /same time/);
  await assert.rejects(backupsToDelete(['ls: error'], { takesDump: true }), /cannot be read/);
});

// ---- the look at live

const BACKUP_KEY = randomBytes(32).toString('base64');
function lookAt(changes = {}) {
  const raw = JSON.stringify(example);
  const image = example.env.ARCHIE_SANDBOX_IMAGE_ID;
  const cfg = withReleaseSettings({ mode: 'live', deployment: 'live', region: 'aws-us-west-2', keeper: false, apiKey: 'fake-operator-key', sealKey: randomBytes(32).toString('base64'),
    backupKey: BACKUP_KEY, source: source('b'), env: { ARCHIE_SANDBOX_IMAGE_ID: image, ARCHIE_GATE_PASSED_IMAGE_ID: image }, migrationPolicy: 'backward-compatible', peopleOwner: 'slack:UOWNER' }, raw);
  const state = { image: 'img-old', source: source('a'), database: 'db-1', data: 'disk-1', backups: 'disk-2', app: 'app-1', configured: true, keyAbsence: 'absent',
    programLogins: 'img-old', namedReads: 'img-old', settingsRevision: cfg.releaseRevision, settingsDigest: cfg.releaseSettings, ...changes.state };
  const app = { status: 'running', imageId: 'img-old', hostname: 'app.fixture.example', command: ['node', 'deploy/release.js', 'start', revision('img-old', 'app')], ...changes.app };
  // Only what the look may use: any other call, a write above all, is not there and fails the test.
  const deployment = {
    async getService() { return app; },
    async getDatabase() { return { connectionString: 'postgres://stand-in' }; },
    async listOwnBackups() { return changes.root ? listing(changes.root) : []; },
    async getOwnBackups() { return reads(changes.root); },
    async getDisk() { return { async getObject(path) { if (changes.copies?.has(path)) return changes.copies.get(path); throw Object.assign(new Error('no'), { status: 404 }); } }; },
  };
  const record = { entries: {}, read: async () => structuredClone(state), write: () => assert.fail('the look wrote the record') };
  const look = () => checkLive({ guard: { deployment }, record, cfg, state }, {
    from: source('a'), commit: 'c'.repeat(40), recordFile: '/private/record.json', now: () => Date.parse(day(20)), checkImage: async () => {},
    fetchHealth: async () => new Response(JSON.stringify({ ok: true }), { headers: { 'x-archie-release': changes.serving ?? revision('img-old', 'app') } }),
    logins: { applied: async () => changes.applied ?? ['001', '002'] }, migrations: async () => ['001', '002', '003'].map((version) => ({ version })) });
  return { look, cfg };
}
/** Three backups on the data disk, of which the two oldest go, and a real sealed copy of each that is asked for. */
async function disks(t, copied, change = () => {}) {
  const root = await temporary(t);
  for (const n of [1, 2, 3]) await backup(root, name(String(n)), { at: day(n) });
  const copies = new Map();
  const backups = { async getObject(path) { if (!copies.has(path)) throw Object.assign(new Error('no'), { status: 404 }); return copies.get(path); }, async putObject(path, bytes) { copies.set(path, bytes); } };
  for (const n of copied) await createMaintenance({ backupKey: BACKUP_KEY }).copyBackup({ from: reads(root), backups, folder: `backups/${name(String(n))}`, release: String(n).repeat(64) });
  await change({ root, copies });
  return { root, copies };
}
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');

test('the look at live says what the update will do, and gives its fingerprint, without a write', async (t) => {
  const check = await lookAt(await disks(t, [1])).look();
  assert.deepEqual([check.pending, check.applied, check.lastApplied, check.uncopied], [['003'], 2, '002', false]);
  assert.deepEqual(check.deletes, [
    { folder: name('1'), backups: [{ at: day(1), dump: sha(DUMP), vault: null, copied: true, restorable: false }] }, // the launcher did not vouch for it
    { folder: name('2'), backups: [{ at: day(2), dump: sha(DUMP), vault: null, copied: false, restorable: null }] }]);
  assert.match(check.updateFingerprint, /^[a-f0-9]{64}$/);
  assert.notEqual(check.updateFingerprint, check.copyFingerprint);
});

test('a copy counts only when it opens and is the same as the backup', async (t) => {
  const copy = '2026-12-01T01-02-03-004Z';
  for (const change of [
    ({ copies }) => copies.set(`${copy}/complete.json`, Buffer.from('{}')),
    ({ copies }) => copies.delete(`${copy}/database.dump`),
    ({ copies }) => copies.get(`${copy}/database.dump`).writeUInt8(1, 30),
    ({ root }) => writeFile(join(root, 'backups', name('1'), 'database.dump'), 'PGDMQ'),
  ]) await assert.rejects(disks(t, [1], change).then((one) => lookAt(one).look()), /does not open, or is not the same/);
  await assert.rejects(disks(t, [1], ({ root }) => writeFile(join(root, 'backups', name('1'), 'database.dump'), 'PGDM')).then((one) => lookAt(one).look()), /not whole/);
});

test('the look refuses when live is not as recorded, or the update would be refused later', async (t) => {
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
    [{ ...await disks(t, []), state: { ownBackups: [{ release: '1'.repeat(64), settled: false }] } }, /copy-backups/],
  ]) await assert.rejects(lookAt(changes).look(), why, JSON.stringify(changes));
});

// ---- the settings, the question, the sign-offs

test('a changed setting gets a higher revision, and nothing outside the release settings can be set', () => {
  assert.deepEqual(nextSettings(example, []), { settings: example, changed: [] });
  const { settings, changed } = nextSettings(example, ['ARCHIE_DB_POOL_MAX=12']);
  assert.deepEqual([settings.revision, settings.env.ARCHIE_DB_POOL_MAX, changed], [2, '12', [{ name: 'ARCHIE_DB_POOL_MAX', from: '10', to: '12' }]]);
  assert.throws(() => nextSettings(example, ['ARCHIL_API_KEY=x']), /for a name in the release settings/);
  assert.throws(() => nextSettings(example, ['ARCHIE_SEPARATE_USERS=maybe']), /do not fit/);
});

const held = (n, more = {}) => ({ folder: name(String(n)), backups: [{ at: day(n), dump: sha(DUMP), vault: null, copied: true, restorable: true, ...more }] });
const deletes = [held(1), { folder: name('2'), backups: [] }];
test('a deletion needs two different names, for exactly this release and these backups', () => {
  const release = { commit: 'c'.repeat(40), source: source('b') };
  const code = deletionCode({ ...release, deletes });
  assert.equal(signedOff(`Reviewer ${code}\nBuilder 2 ${code}\n`, code), true);
  assert.equal(signedOff(`Reviewer ${code}\nreviewer ${code}\n`, code), false);
  assert.equal(signedOff(`Reviewer ${code}\nBuilder 2 ${name('1')}\n`, code), false);
  assert.equal(signedOff('', code), false);
  assert.equal(deletionCode({ ...release, deletes: [held(1, { copied: false, restorable: null }), deletes[1]] }), code, 'its copy is no other backup');
  for (const other of [{ deletes: [held(1, { dump: sha('other') }), deletes[1]] }, { deletes: [held(1)] }, { source: source('d') }, { commit: 'd'.repeat(40) }]) {
    assert.notEqual(deletionCode({ ...release, deletes, ...other }), code);
  }
});

const checkOf = (commit, more = {}) => ({ commit, source: source('b'), from: source('a'), liveImage: 'img-old', applied: 2, lastApplied: '002', pending: [], deletes: [], uncopied: false,
  updateFingerprint: '5'.repeat(64), copyFingerprint: '6'.repeat(64), ...more });
test('the question comes first and alone, and says what is deleted', () => {
  const text = goQuestion({ release: { changes: ['One (#1)'], changed: [], foreign: ['web/x.js'] }, check: checkOf('c'.repeat(40), { pending: ['003'], deletes }) });
  const [question, details] = text.split('\n---\n');
  assert.equal(question, 'OK to update the live archie to today\'s release, with 1 change and 1 database migration? Its start also deletes 2 old backups, which two teammates confirm first.');
  for (const part of ['- One (#1)', 'Migrations 003', `Deletes ${name('1')}`, 'was opened and is the same', 'web/x.js', '5'.repeat(12)]) assert.ok(details.includes(part), part);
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
  const f = { at, git, runner, live, merge, digest, settings, record: at('private/record.json'), folder: at('release1'), said: [], ran: [], conclusion: 'success', npmFails: 1, look: {} };
  const run = (file, args, { cwd } = {}) => {
    f.ran.push([file, ...args]);
    if (file === 'git') return new Promise((done, failed) => { execFile('git', args, { cwd, env, encoding: 'utf8' }, (error, stdout) => (error ? failed(error) : done(stdout.trim()))); });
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

test('prepare raises the settings revision for a change, and stops when there is nothing to release', async (t) => {
  const f = await daily(t);
  await assert.rejects(f.prepare(), /Nothing to release/);
  await f.prepare('ARCHIE_DB_POOL_MAX=12');
  const { commit } = JSON.parse(await f.file('release.json'));
  const settings = JSON.parse(f.git(f.runner, 'show', `${commit}:deploy/live-settings.json`));
  assert.deepEqual([settings.revision, settings.env.ARCHIE_DB_POOL_MAX], [2, '12']);
  assert.match(await f.file('go-question.md'), /ARCHIE_DB_POOL_MAX: from 10 to 12/);
});

test('prepare does not guess which release is live', async (t) => {
  const f = await daily(t);
  await f.merge('2', 'Second');
  await writeFile(f.settings, JSON.stringify({ source: source('0') }), { mode: 0o600 });
  await assert.rejects(f.prepare(), /No release branch has the image/);
  await assert.rejects(access(join(f.folder, 'release.json')));
});

test('ready refuses when live moved, a copy is missing or a deletion lacks its two sign-offs', async (t) => {
  const f = await daily(t);
  await f.merge('2', 'Second');
  f.look = { deletes: [held(1, { copied: false, restorable: null })] };
  await f.prepare();
  const after = await f.file('after-the-go.txt');
  assert.ok(after.includes('copy-backups') && after.indexOf('copy-backups') < after.indexOf('ready'));
  await assert.rejects(f.daily.ready(f.folder), /no copy yet/);
  f.look = { deletes: [held(1)] };
  const code = deletionCode(JSON.parse(await f.file('check.json')));
  assert.ok(f.said.at(-1).includes(code));
  await assert.rejects(f.daily.ready(f.folder), /two sign-offs/);
  await writeFile(join(f.folder, 'deletion-ok'), `Reviewer ${code}\n`);
  await assert.rejects(f.daily.ready(f.folder), /two sign-offs/);
  await writeFile(join(f.folder, 'deletion-ok'), `Reviewer ${code}\nBuilder 2 ${code}\n`);
  await f.daily.ready(f.folder);
  assert.match(f.said.at(-1), /^READY/);
  f.look = { ...f.look, updateFingerprint: '7'.repeat(64) };
  await assert.rejects(f.daily.ready(f.folder), /Something moved/);
  // The same folder with another backup in it: the go is stale, and after a new prepare so are the sign-offs.
  f.look = { deletes: [held(1, { dump: sha('other') })] };
  await assert.rejects(f.daily.ready(f.folder), /Something moved/);
  await f.prepare();
  assert.match(f.said.at(-1), /ANOTHER ONE THAN LAST TIME/);
  await assert.rejects(f.daily.ready(f.folder), /two sign-offs/);
});

test('the release folder is private, no link and outside every checkout', async (t) => {
  const f = await daily(t);
  await f.merge('2', 'Second');
  await mkdir(f.at('open'), { mode: 0o755 });
  await mkdir(f.at('mine'), { mode: 0o700 });
  await symlink(f.at('mine'), f.at('linked'));
  for (const [where, why] of [['open', /private/], ['linked', /folder of your own/], ['wt/runner/out', /outside every checkout/]]) await assert.rejects(f.daily.prepare(f.settings, f.record, f.at(where)), why);
  assert.deepEqual(await readdir(f.at('mine')), []);
  assert.ok(!f.ran.some((one) => one.includes('push')));
});
