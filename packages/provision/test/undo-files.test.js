// Runs the real program from undo-files.js on a folder that stands in for a bot's disk.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createFakeArchil } from '../src/fake-archil.js';
import { createMemoryStore, createProvisioner } from '../src/index.js';
import { memoryArgv, memoryInput, readMemory } from '../src/memory-files.js';
import { keepingFirst, readUndo, undoArgv, undoing, UNDO_LIMITS } from '../src/undo-files.js';

const FILES = { 'memory/index.md': '- cat: Miso\n', 'memory/facts/cat.md': 'Miso', 'workspace/plan.md': 'one', 'workspace/src/a.js': 'a', 'AGENTS.md': 'job' };
function disk(t, files = FILES) {
  const top = mkdtempSync(path.join(os.tmpdir(), 'archie-undo-'));
  t.after(() => rmSync(top, { recursive: true, force: true }));
  const root = path.join(top, 'bot');
  mkdirSync(root);
  const at = (name) => path.join(root, name);
  const put = (name, text) => { mkdirSync(path.dirname(at(name)), { recursive: true }); writeFileSync(at(name), text); };
  for (const [name, text] of Object.entries(files)) put(name, text);
  const store = at('runs/.undo');
  const spawn = (argv, input) => spawnSync(argv[0], argv.slice(1), { input, encoding: 'utf8', maxBuffer: 8e6 });
  /** first: code that runs before the program, in its process. */
  const raw = (what, first = '') => { const [, node, e, source, ...rest] = undoArgv(root, what).slice(1); return spawn([node, e, first + source, ...rest]); };
  const ask = (what) => { const r = raw(what); return readUndo({ stdout: r.stdout, exitCode: r.status }); };
  const goBack = (id) => ask({ undo: id, seen: ask({ look: id }).changes.seen });
  return {
    top, root, at, put, store, ask, raw, goBack, spawn,
    keep: (runId) => { const r = spawn(keepingFirst(root, runId, ['echo', 'the run'])); assert.deepEqual([r.stdout, r.stderr, r.status], ['the run\n', '', 0]); },
    names: () => (existsSync(store) ? readdirSync(store).sort().reverse() : []),
    runs: () => ask({ list: true }).points.map((p) => p.run),
    forget: (what, first = '') => { const [, node, e, source, ...rest] = memoryArgv(root).slice(1); const r = spawn([node, e, first + source, ...rest], memoryInput(what)); return readMemory({ stdout: r.stdout, exitCode: r.status }); },
    text: (name) => readFileSync(at(name), 'utf8'),
    has: (name) => existsSync(at(name)),
  };
}
const none = { paths: [], count: 0 };

test('going back: what was changed, removed and added since is as it was, and that can be undone too', (t) => {
  const d = disk(t);
  chmodSync(d.at('workspace/src/a.js'), 0o755);
  d.keep('r1');
  const [point] = d.ask({ list: true }).points;
  assert.deepEqual([point.run, point.memory, point.files, Math.abs(point.at - Date.now()) < 60_000], ['r1', true, true, true]);
  const { seen, ...same } = d.ask({ look: point.id }).changes;
  assert.deepEqual(same, { back: none, older: none, away: none, more: false, memory: true, files: true });
  assert.match(seen, /^[0-9a-f]{64}$/);

  d.put('memory/facts/cat.md', 'Tom!');
  rmSync(d.at('workspace/src'), { recursive: true });
  d.put('workspace/new.md', 'new');
  d.put('AGENTS.md', 'another job');
  const { seen: later, ...changes } = d.ask({ look: point.id }).changes;
  assert.notEqual(later, seen);
  assert.deepEqual(changes, {
    back: { paths: ['workspace/src/a.js'], count: 1 }, older: { paths: ['memory/facts/cat.md'], count: 1 }, away: { paths: ['workspace/new.md'], count: 1 }, more: false, memory: true, files: true });
  assert.equal(d.text('memory/facts/cat.md'), 'Tom!', 'looking changes nothing');

  const after = d.goBack(point.id).points;
  assert.deepEqual(after.map((p) => p.run), [null, 'r1']);
  assert.deepEqual([d.text('memory/facts/cat.md'), d.text('workspace/src/a.js'), d.has('workspace/new.md')], ['Miso', 'a', false]);
  assert.equal(statSync(d.at('workspace/src/a.js')).mode & 0o777, 0o755);
  assert.equal(d.text('AGENTS.md'), 'another job', 'its instructions are not part of it');
  d.goBack(after[0].id);
  assert.deepEqual([d.text('memory/facts/cat.md'), d.has('workspace/src/a.js'), d.text('workspace/new.md')], ['Tom!', false, 'new']);
});

test('a point stays as it was, whatever is written to the files afterwards, also after going back to it', (t) => {
  const d = disk(t);
  d.keep('r1');
  appendFileSync(d.at('workspace/plan.md'), ' two');
  d.keep('r2');
  const [r2, r1] = d.names();
  const ino = (name) => statSync(d.at(name)).ino;
  assert.equal(ino(`runs/.undo/${r1}/workspace/src/a.js`), ino(`runs/.undo/${r2}/workspace/src/a.js`), 'what did not change is there once');
  assert.notEqual(ino(`runs/.undo/${r1}/workspace/src/a.js`), ino('workspace/src/a.js'), 'but never shared with the bot’s own');
  d.goBack(r1);
  appendFileSync(d.at('workspace/plan.md'), ' three');
  appendFileSync(d.at('workspace/src/a.js'), ' more');
  const of = (n, name) => d.text(`runs/.undo/${n}/workspace/${name}`);
  assert.deepEqual([of(r1, 'plan.md'), of(r2, 'plan.md'), of(r1, 'src/a.js'), of(r2, 'src/a.js')], ['one', 'one two', 'a', 'a']);
});

test('no second point for a run that starts again, nor when nothing was written since the last one', (t) => {
  const d = disk(t);
  d.keep('r1');
  d.put('workspace/plan.md', 'half done');
  d.keep('r1');
  assert.deepEqual(d.runs(), ['r1']);
  assert.equal(d.text(`runs/.undo/${d.names()[0]}/workspace/plan.md`), 'one', 'how it was before the first try');
  d.keep('r2');
  d.keep('r3');
  assert.deepEqual(d.runs(), ['r3', 'r1'], 'the same files, now before the later run');
});

test('ten at most, a week at most; what is left over from a copy that was cut off is cleared', (t) => {
  const d = disk(t);
  for (let i = 0; i < UNDO_LIMITS.points + 2; i++) { d.put('workspace/plan.md', `v${i}`); d.keep(`r${i}`); }
  assert.equal(d.names().length, UNDO_LIMITS.points);
  const newest = d.names()[0];
  assert.match(newest, /-r11$/);
  renameSync(path.join(d.store, newest), path.join(d.store, `${Date.now() - (UNDO_LIMITS.days + 1) * 86_400_000}-old`));
  mkdirSync(path.join(d.store, '.new/memory'), { recursive: true });
  assert.ok(!d.runs().includes('old'));
  d.put('workspace/plan.md', 'last');
  d.keep('last');
  assert.ok(!d.names().includes('.new'));
});

test('too much to copy: only the memory is kept, and the run starts all the same', (t) => {
  const d = disk(t);
  writeFileSync(d.at('workspace/big'), '');
  truncateSync(d.at('workspace/big'), UNDO_LIMITS.bytes + 1);
  d.keep('r1');
  const [p] = d.ask({ list: true }).points;
  assert.deepEqual([p.memory, p.files], [true, false]);
  d.put('memory/facts/cat.md', 'Tom!');
  assert.deepEqual(d.ask({ look: p.id }).changes.older.paths, ['memory/facts/cat.md']);
  d.goBack(p.id);
  assert.deepEqual([d.text('memory/facts/cat.md'), d.has('workspace/big')], ['Miso', true], 'its work files stay as they are');
});

test('links are copied as links and never followed; one in the place of the points stops the copy, not the run', (t) => {
  const d = disk(t);
  writeFileSync(path.join(d.top, 'secret'), 'SECRET');
  symlinkSync(path.join(d.top, 'secret'), d.at('workspace/link'));
  symlinkSync(d.top, d.at('workspace/up'));
  d.keep('r1');
  const [n] = d.names();
  assert.ok(lstatSync(path.join(d.store, n, 'workspace/up')).isSymbolicLink());
  rmSync(d.at('workspace/link'));
  d.goBack(n);
  assert.equal(readlinkSync(d.at('workspace/link')), path.join(d.top, 'secret'));
  assert.equal(readFileSync(path.join(d.top, 'secret'), 'utf8'), 'SECRET');

  const e = disk(t);
  mkdirSync(e.at('runs'));
  mkdirSync(path.join(e.top, 'elsewhere'));
  symlinkSync(path.join(e.top, 'elsewhere'), e.store);
  e.keep('r1');
  assert.deepEqual(readdirSync(path.join(e.top, 'elsewhere')), []);
  assert.deepEqual(e.ask({ list: true }), { points: [] });
});

test('forgetting takes the memory out of every point, and the work files of it stay', (t) => {
  for (const what of [{ file: 'facts/cat.md' }, { all: true }]) {
    const d = disk(t);
    d.keep('r1');
    d.put('memory/facts/dog.md', 'Rex');
    d.keep('r2');
    d.forget(null);
    assert.ok(d.ask({ list: true }).points.every((p) => p.memory), 'looking forgets nothing');
    d.forget(what);
    assert.deepEqual(d.ask({ list: true }).points.map((p) => [p.run, p.memory, p.files]), [['r2', false, true], ['r1', false, true]]);
    assert.doesNotMatch(d.spawn(['grep', '-r', 'Miso', d.root]).stdout, /Miso/);
    d.keep('r3');
    assert.equal(d.ask({ list: true }).points[0].memory, true, 'and the next point has it again, as it is now');
    rmSync(d.at('workspace'), { recursive: true });
  }
  const only = disk(t, { 'memory/index.md': '- x\n', 'workspace/plan.md': 'x' });
  truncateSync(only.at('workspace/plan.md'), UNDO_LIMITS.bytes + 1);
  only.keep('r1');
  only.forget({ all: true });
  assert.deepEqual(only.names(), [], 'a point with nothing left in it is gone');
});

test('a point that is not there changes nothing and says so; what is asked for and what comes back is checked', (t) => {
  const d = disk(t);
  d.keep('r1');
  const gone = d.ask({ undo: `${Date.now()}-nope` });
  assert.deepEqual([gone.gone, gone.points.length], [true, 1]);
  assert.deepEqual(undoing({}), { list: true });
  assert.deepEqual(undoing({ look: '1700000000000-r1' }), { look: '1700000000000-r1' });
  for (const bad of ['', '..', '../x', '1700000000000-../x', '1700000000000-a/b', '.new', 5, null]) for (const key of ['look', 'undo']) assert.equal(undoing({ [key]: bad, seen: 'a'.repeat(64) }), null, `${key} ${bad}`);
  const seen = 'a'.repeat(64);
  assert.deepEqual(undoing({ undo: '1700000000000-r1', seen }), { undo: '1700000000000-r1', seen });
  for (const bad of [undefined, null, 5, 'x', `${seen}a`]) assert.equal(undoing({ undo: '1700000000000-r1', seen: bad }), null);
  assert.equal(undoing({ look: '1700000000000-r1', undo: '1700000000000-r1', seen }), null);
  for (const [stdout, exitCode] of [['', 0], ['{}', 0], ['{"points":[]}', 1], ['null', 0]]) assert.throws(() => readUndo({ stdout, exitCode }), /earlier states/);
  assert.deepEqual(readUndo({ stdout: '{"points":[{"id":"<b>"},{"id":5},null]}', exitCode: 0 }), { points: [] });
});

/** Ends the process right after the nth rename, as a sandbox that stops would. */
const dieAfter = (n) => `{ const fs = require('node:fs'); const { renameSync } = fs; let n = ${n}; fs.renameSync = (...a) => { renameSync(...a); if (--n === 0) process.kill(process.pid, 'SIGKILL'); }; }\n`;

test('a restore that was cut off after any of its steps is finished before anything else', (t) => {
  // The plan, memory out, memory in, workspace out, workspace in, the point of what was there.
  for (let step = 1; step <= 6; step++) {
    for (const next of ['a run', 'a run in a channel', 'the list', 'a forget']) {
      const d = disk(t);
      d.keep('r1');
      d.put('memory/facts/cat.md', 'Tom!');
      d.put('workspace/plan.md', 'two');
      const [id] = d.names();
      const cut = d.raw({ undo: id, seen: d.ask({ look: id }).changes.seen }, dieAfter(step));
      assert.equal(cut.signal, 'SIGKILL', `step ${step}`);
      if (next === 'a run') d.keep('r2');
      else if (next === 'a run in a channel') assert.equal(d.spawn(keepingFirst(d.root, null, ['cat', d.at('workspace/plan.md')])).stdout, 'one');
      else if (next === 'the list') d.ask({ list: true });
      else d.forget({ file: 'facts/none.md' });
      const why = `step ${step}, then ${next}`;
      assert.deepEqual([d.text('memory/facts/cat.md'), d.text('workspace/plan.md')], ['Miso', 'one'], why);
      assert.ok(!d.names().includes('.going'), why);
      const old = d.names().find((n) => n.endsWith('-undo'));
      assert.deepEqual([d.text(`runs/.undo/${old}/workspace/plan.md`), d.has(`runs/.undo/${old}/memory`)], ['two', next !== 'a forget'], why);
    }
  }
});

test('a restore that can’t be finished stops the run, with or without a copy; its own words say why', (t) => {
  const d = disk(t);
  d.keep('r1');
  mkdirSync(path.join(d.store, '.going/old'), { recursive: true });
  for (const [id, command] of [['r2', ['echo', 'x']], [null, ['echo', 'x']], ['r2', ['echo', 'x'.repeat(89 * 1024)]]]) {
    const r = d.spawn(keepingFirst(d.root, id, command));
    assert.deepEqual([r.status, r.stdout], [75, '']);
    assert.match(r.stderr, /could not be finished/);
  }
});

test('forgetting finds the memory of a point that gets another name while it is looking', (t) => {
  const d = disk(t);
  d.keep('r1');
  const [id] = d.names();
  // Right after the first list of the points, a run that found nothing changed takes the only one over.
  const race = `{ const fs = require('node:fs'); const { readdirSync } = fs; let on = true; fs.readdirSync = (...a) => { const all = readdirSync(...a);
    if (on && all.includes('${id}')) { on = false; fs.renameSync('${d.store}/${id}', '${d.store}/${Date.now()}-r2'); } return all; }; }\n`;
  d.forget({ file: 'facts/cat.md' }, race);
  assert.deepEqual(d.ask({ list: true }).points.map((p) => [p.run, p.memory]), [['r2', false]]);
  assert.equal(d.spawn(['grep', '-r', 'Miso', d.root]).stdout, '');
});

test('what the owner was shown is what is done: with other files, or a point that lost its memory, it is shown again', (t) => {
  const d = disk(t);
  d.keep('r1');
  d.put('workspace/plan.md', 'two');
  const [id] = d.names();
  const { seen } = d.ask({ look: id }).changes;
  d.put('workspace/plan.md', 'three!');
  const now = d.ask({ undo: id, seen });
  assert.deepEqual([now.changes.older.paths, d.text('workspace/plan.md')], [['workspace/plan.md'], 'three!']);
  d.forget({ all: true });
  assert.ok(d.ask({ undo: id, seen: now.changes.seen }).changes);
  assert.equal(d.text('workspace/plan.md'), 'three!');
  const last = d.ask({ look: id }).changes.seen;
  d.put('workspace/other.md', 'x');
  rmSync(d.at('workspace/other.md'));
  d.keep('r2'); // shares files with the point, which is no change to it
  assert.ok(d.ask({ undo: id, seen: last }).points);
  assert.equal(d.text('workspace/plan.md'), 'one');
});

test('what is shown and what is confirmed are one view, however the bot writes meanwhile', (t) => {
  const d = disk(t);
  d.keep('r1');
  const [id] = d.names();
  // The bot writes a new file each time its workspace has just been listed: the first `most` times.
  const writes = (most) => `{ const fs = require('node:fs'); const { readdirSync } = fs; let n = 0; fs.readdirSync = (dir, ...a) => { const all = readdirSync(dir, ...a);
    if (dir === '${d.at('workspace')}' && n < ${most}) fs.writeFileSync(dir + '/late' + n++ + '.md', 'x'); return all; }; }\n`;
  const look = (first) => { const r = d.raw({ look: id }, first); return readUndo({ stdout: r.stdout, exitCode: r.status }).changes; };
  const once = look(writes(1));
  assert.deepEqual(once.away.paths, ['workspace/late0.md'], 'looked again');
  // It never stops: whatever was shown, a file that wasn't is not moved.
  const never = look(writes(1000));
  const missed = d.spawn(['ls', d.at('workspace')]).stdout.split('\n').filter((f) => f.startsWith('late') && !never.away.paths.includes(`workspace/${f}`));
  assert.ok(missed.length > 0);
  assert.ok(d.ask({ undo: id, seen: never.seen }).changes);
  for (const f of missed) assert.ok(d.has(`workspace/${f}`));
  const last = d.ask({ look: id }).changes;
  assert.ok(d.ask({ undo: id, seen: last.seen }).points);
});

test('the preview says what the point has now, after its memory was forgotten', (t) => {
  const d = disk(t);
  d.keep('r1');
  const [id] = d.names();
  const before = d.ask({ look: id }).changes;
  d.forget({ all: true });
  const { changes } = d.ask({ undo: id, seen: before.seen });
  assert.deepEqual([before.memory, before.files, changes.memory, changes.files], [true, true, false, true]);
});

test('a point that got too old since it was looked at is gone, and nothing changes', (t) => {
  const d = disk(t);
  d.keep('r1');
  d.put('workspace/plan.md', 'two');
  const { seen } = d.ask({ look: d.names()[0] }).changes;
  const old = `${Date.now() - (UNDO_LIMITS.days + 1) * 86_400_000}-r1`;
  renameSync(path.join(d.store, d.names()[0]), path.join(d.store, old));
  assert.deepEqual(d.ask({ undo: old, seen }), { points: [], gone: true });
  assert.equal(d.text('workspace/plan.md'), 'two');
});

test('a change of only a file’s mode, or of an empty folder, is a change', (t) => {
  const d = disk(t);
  mkdirSync(d.at('workspace/empty'));
  d.keep('r1');
  chmodSync(d.at('workspace/plan.md'), 0o755);
  rmSync(d.at('workspace/empty'), { recursive: true });
  mkdirSync(d.at('workspace/later'));
  const [id] = d.names();
  const { back, older, away } = d.ask({ look: id }).changes;
  assert.deepEqual([back.paths, older.paths, away.paths], [['workspace/empty/'], ['workspace/plan.md'], ['workspace/later/']]);
  d.goBack(id);
  assert.deepEqual([d.has('workspace/empty'), d.has('workspace/later')], [true, false]);
  // One that its owner can no longer run is a change too: a copy keeps that.
  chmodSync(d.at('workspace/plan.md'), 0o755);
  d.keep('r3');
  chmodSync(d.at('workspace/plan.md'), 0o655);
  const run = d.names().find((n) => n.endsWith('-r3'));
  assert.deepEqual(d.ask({ look: run }).changes.older.paths, ['workspace/plan.md']);
  d.goBack(run);
  assert.equal(statSync(d.at('workspace/plan.md')).mode & 0o777, 0o755);
  d.goBack(id);
  const again = d.ask({ look: id }).changes;
  assert.deepEqual([again.back, again.older, again.away], [none, none, none]);
});

test('a command that would get too long goes without the copy', () => {
  const long = ['archie-cc-run', 'x'.repeat(89 * 1024)];
  assert.deepEqual(keepingFirst('/b', 'r', long).slice(-3), ['{"keep":"r"}', ...long]);
  assert.equal(keepingFirst('/b', 'r', long)[4], '');
  assert.deepEqual(keepingFirst('/b', 'r', ['a', 'b c']).slice(-2), ['a', 'b c']);
});

async function world(onRun) {
  const api = createFakeArchil({ onRun });
  const { imageId } = await api.buildImage({ dockerfile: 'FROM x\n' });
  const store = createMemoryStore();
  const [userId, botId] = [randomUUID(), randomUUID()];
  store.addUser(userId);
  store.addBot(botId, userId);
  const prov = createProvisioner({ api, store, imageId, settle: { waitMs: 60, retryMs: 10, callMs: 30 } });
  await prov.provisionUser(userId);
  await prov.addBot(userId, botId);
  return { api, store, prov, userId, botId };
}

test('botUndo: as the bots’ user, on record meanwhile; looking goes on beside a run, going back waits until it is over', async () => {
  const order = [];
  let finish;
  const busy = new Promise((r) => { finish = r; });
  const w = await world(async ({ argv }) => {
    if (argv[1] !== 'start') return {};
    if (argv.includes('archie-cc-run')) { order.push('run'); await busy; order.push('run over'); return { stdout: '{"type":"result","ok":true,"sessionId":"s","text":"x"}\n' }; }
    assert.deepEqual(argv.slice(3, 7), ['archie', 'env', 'node', '-e']);
    assert.equal(argv.at(-2), `/mnt/archil/bots/${w.botId}`);
    order.push([argv.at(-1), (await w.store.listLaunches(w.userId)).some((l) => l.runId === 'undo')]);
    return { stdout: '{"points":[]}' };
  });
  const running = w.prov.runBot(w.userId, w.botId, { event: { text: 'hi' }, runId: 'r1' });
  while (!order.length) await new Promise((r) => { setTimeout(r, 5); });
  assert.deepEqual(await w.prov.botUndo(w.userId, w.botId, { list: true }), { points: [] });
  const back = w.prov.botUndo(w.userId, w.botId, { undo: '1700000000000-r1', seen: 'x' });
  await new Promise((r) => { setTimeout(r, 40); });
  finish();
  await Promise.all([running, back]);
  assert.deepEqual(order, ['run', ['{"list":true}', true], 'run over', ['{"undo":"1700000000000-r1","seen":"x"}', true]]);
  assert.deepEqual(await w.store.listLaunches(w.userId), []);
  const other = randomUUID();
  w.store.addUser(other);
  await assert.rejects(w.prov.botUndo(other, w.botId, { list: true }));
});
