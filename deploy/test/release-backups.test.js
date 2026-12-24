// Which old backups an update deletes (release-backups.js), with real sealed copies on two disks in memory. Nothing here is real data.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { createMaintenance } from '../archil-maintenance.js';
import { preMigrationFolder } from '../pre-migration-backup.js';
import { asideName, expireReleaseBackups } from '../release-backups.js';

const NOW = Date.parse('2026-12-24T12:00:00.000Z');
const hex = (digit) => digit.repeat(64);
const when = (days) => new Date(NOW - days * 86_400_000).toISOString();
const nameOf = (iso) => iso.replace(/[:.]/g, '-');
const DUMP = Buffer.from('PGDMP made-up dump');

function disk() {
  const files = new Map();
  return { files,
    async getObject(key) { if (!files.has(key)) throw Object.assign(new Error('not found'), { status: 404 }); return Buffer.from(files.get(key)); },
    async putObject(key, value) { files.set(key, Buffer.from(value)); } };
}

async function setup() {
  const maintenance = createMaintenance({ backupKey: randomBytes(32).toString('base64') });
  const [data, backups] = [disk(), disk()];
  const times = new Map(); // of the dumps on the data disk
  const calls = [];
  const s = { maintenance, data, backups, calls, state: { data: 'd', backups: 'b' }, fail: undefined };
  /** A release's backup on the data disk, and its sealed copy unless copied is false. */
  s.take = async (digit, days, { part = '', copied = true, vouched = true } = {}) => {
    const [release, createdAt] = [hex(digit), when(days)];
    const folder = `backups/${preMigrationFolder(release)}${part}`;
    data.files.set(`${folder}/complete.json`, JSON.stringify({ release, pending: ['0042'], dump: true, dumpBytes: DUMP.length, vault: false, createdAt }));
    data.files.set(`${folder}/database.dump`, DUMP);
    times.set(`${folder}/database.dump`, Date.parse(createdAt));
    const dump = createHash('sha256').update(DUMP).digest('hex');
    if (copied) await maintenance.copyBackup({ from: data, backups, folder, release, expected: vouched ? [{ release, createdAt, dump, vault: null }] : [] });
    return preMigrationFolder(release);
  };
  s.touch = (key, days) => times.set(key, Date.parse(when(days)));
  s.leftover = (name, days) => { data.files.set(`backups/${name}/database.dump`, DUMP); s.touch(`backups/${name}/database.dump`, days); };
  s.names = (slot) => [...new Set([...(slot === 'data' ? data : backups).files.keys()].map((key) => key.split('/')[slot === 'data' ? 1 : 0]))].sort();
  const resources = {
    async listReleaseBackups(slot) {
      const { files } = s[slot];
      return s.names(slot).filter((name) => [...files.keys()].some((key) => key.includes(`${name}/`) && key.endsWith('database.dump'))).map((name) => {
        const keys = [...files.keys()].filter((key) => key.includes(`${name}/`));
        const at = slot === 'data' ? Math.max(...keys.map((key) => times.get(key) ?? 0)) : Date.parse(name.replace(/T(\d\d)-(\d\d)-(\d\d)-/, 'T$1:$2:$3.'));
        return { name, whole: keys.some((key) => key.endsWith('complete.json')), at, bytes: 1 };
      });
    },
    async dropReleaseBackups(slot, id, all) {
      calls.push(slot);
      assert.equal(id, s.state[slot]);
      for (const { name, at } of all) {
        assert.equal(Number.isFinite(at), true);
        if (s.fail === name) throw new Error('stand-in: cut off');
        for (const key of [...s[slot].files.keys()]) if (key.includes(`${name}/`)) s[slot].files.delete(key);
      }
    },
  };
  s.expire = (more) => expireReleaseBackups({ resources, maintenance, from: data, backups, state: s.state, liveFolder: preMigrationFolder(hex('f')), now: NOW,
    marking: async (names) => { calls.push(['marking', names]); }, reconcile: async (there) => { calls.push(['reconcile', [...there]]); }, ...more });
  return s;
}

test('what is older than 7 days goes from both disks, the folder before its copy; the newest that restore takes and all newer stay', async () => {
  const s = await setup();
  const old = await s.take('1', 30);
  await s.take('1', 29, { part: '/retry' });
  const mid = await s.take('2', 9);
  const fresh = await s.take('3', 2);
  assert.deepEqual(await s.expire(), { deleted: { data: [old, mid], backups: [30, 29, 9].map((days) => nameOf(when(days))) }, problems: [] });
  assert.deepEqual([s.names('data'), s.names('backups')], [[fresh], [nameOf(when(2))]]);
  assert.deepEqual(s.calls.map((one) => (Array.isArray(one) ? one[0] : one)), ['data', 'marking', 'backups', 'reconcile']);
  // No newer one: the last stays, however old.
  const only = await setup();
  await only.take('1', 30);
  await only.take('2', 20);
  assert.deepEqual((await only.expire()).deleted.backups, [nameOf(when(30))]);
  assert.deepEqual(only.names('backups'), [nameOf(when(20))]);
});

test('a folder on the data disk without its own old copy stays, whatever its name and times say', async () => {
  const s = await setup();
  const uncopied = await s.take('1', 30, { copied: false });
  const retried = await s.take('2', 29);
  await s.take('2', 28, { part: '/retry', copied: false });
  const touched = await s.take('4', 27);
  s.touch(`backups/${touched}/database.dump`, 1);
  const other = await s.take('5', 26);
  s.data.files.set(`backups/${other}/complete.json`, JSON.stringify({ release: hex('5'), createdAt: when(1) })); // another backup by now
  const garbled = await s.take('6', 25);
  s.data.files.set(`backups/${garbled}/complete.json`, '{');
  const live = await s.take('f', 24);
  s.leftover('.pending-aB3dE6', 23);
  await s.take('3', 2);
  const before = [s.names('data'), s.names('backups')];
  assert.deepEqual(await s.expire(), { deleted: { data: [], backups: [] }, problems: [] });
  assert.deepEqual([s.names('data'), s.names('backups')], before, 'a copy stays as long as its folder');
  for (const name of [uncopied, retried, touched, other, garbled, live, '.pending-aB3dE6']) assert.ok(before[0].includes(name));
});

test('a backup that an update recorded and that was never seen copied stays, on both disks', async () => {
  const s = await setup();
  const old = await s.take('1', 30);
  await s.take('2', 2);
  s.state.ownBackups = [{ release: hex('1'), createdAt: when(29) }];
  assert.deepEqual((await s.expire()).deleted, { data: [], backups: [] });
  s.state.ownBackups[0].settled = true;
  assert.deepEqual((await s.expire()).deleted, { data: [old], backups: [nameOf(when(30))] });
});

test('a copy that no release made, one of another key, or one that restore refuses is no reason to delete, and the first two never go', async () => {
  const s = await setup();
  await s.take('1', 30);
  // The operator's own backups name no release: one older than the release's, one newer.
  const byHand = async (days) => {
    const createdAt = when(days);
    const own = disk();
    own.files.set('x/complete.json', JSON.stringify({ release: null, pending: ['0042'], dump: true, dumpBytes: DUMP.length, vault: false, createdAt }));
    own.files.set('x/database.dump', DUMP);
    const { restorable } = await s.maintenance.copyBackup({ from: own, backups: s.backups, folder: 'x', release: null, expected: [{ release: null, createdAt, dump: createHash('sha256').update(DUMP).digest('hex'), vault: null }] });
    assert.equal(restorable, true);
    return nameOf(createdAt);
  };
  const names = [await byHand(40), await byHand(3)];
  // And one under another key.
  const foreign = await setup();
  await foreign.take('1', 35);
  for (const [key, value] of foreign.backups.files) s.backups.files.set(key, value);
  names.push(nameOf(when(35)));
  await s.take('2', 2, { vouched: false });
  assert.deepEqual((await s.expire()).deleted, { data: [], backups: [] });
  assert.ok(s.names('backups').includes(nameOf(when(30))), 'the last copy of a release\'s backup that restore takes');
  await s.take('3', 1);
  assert.deepEqual((await s.expire()).deleted.backups, [nameOf(when(30))]);
  for (const name of names) assert.ok(s.names('backups').includes(name));
  const none = await setup();
  await none.take('1', 30, { vouched: false });
  await none.take('2', 2, { vouched: false });
  const { deleted, problems } = await none.expire();
  assert.deepEqual([deleted, problems.map(({ reason }) => reason), none.calls], [{ data: [], backups: [] }, ['BACKUP_EXPIRE'], []]);
});

test('a deletion that is cut off names what is really gone, and keeps the copy of a folder that is still there', async () => {
  const s = await setup();
  const [one, two] = [await s.take('1', 30), await s.take('2', 20)];
  await s.take('3', 2);
  s.fail = two;
  const { deleted, problems } = await s.expire();
  assert.deepEqual([deleted, problems.length], [{ data: [one], backups: [nameOf(when(30))] }, 1]);
  s.fail = undefined;
  assert.deepEqual((await s.expire()).deleted, { data: [two], backups: [nameOf(when(20))] });
  // Moved aside and no further: not called deleted, and its copy stays.
  const cut = await setup();
  const name = await cut.take('1', 30);
  const newer = await cut.take('2', 2);
  const aside = asideName(name);
  const expired = await cut.expire({ resources: {
    async listReleaseBackups(slot) { return slot === 'data' ? [{ name: cut.moved ? aside : name, whole: true, at: Date.parse(when(30)) }, { name: newer, whole: true, at: Date.parse(when(2)) }] : [{ name: nameOf(when(30)), whole: true, at: Date.parse(when(30)) }, { name: nameOf(when(2)), whole: true, at: Date.parse(when(2)) }]; },
    async dropReleaseBackups(slot) { if (slot === 'data') { cut.moved = true; throw new Error('stand-in: cut off'); } },
  }, liveFolder: undefined });
  assert.deepEqual([cut.moved, expired.deleted.data], [true, []]);
});
