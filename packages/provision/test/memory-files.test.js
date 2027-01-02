// Runs the real program from memory-files.js on a folder that stands in for a bot's disk.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createFakeArchil } from '../src/fake-archil.js';
import { createMemoryStore, createProvisioner, UnresolvedRunError } from '../src/index.js';
import { forgetting, memoryArgv, memoryInput, readMemory, writing } from '../src/memory-files.js';

function disk(t, files = {}) {
  const top = mkdtempSync(path.join(os.tmpdir(), 'archie-memory-'));
  t.after(() => rmSync(top, { recursive: true, force: true }));
  const root = path.join(top, 'bot');
  mkdirSync(root);
  const put = (name, text) => { const f = path.join(root, name); mkdirSync(path.dirname(f), { recursive: true }); writeFileSync(f, text); };
  for (const [name, text] of Object.entries(files)) put(name, text);
  const run = (forget, how) => {
    const [, , ...node] = memoryArgv(root); // without the user and env
    const r = spawnSync(process.execPath, node.slice(1), { input: memoryInput(forget, how), encoding: 'utf8', maxBuffer: 8e6 });
    if (r.status !== 0) assert.match(r.stderr, /ENOTDIR|ELOOP/); // the only failures these tests are about
    return readMemory({ stdout: r.stdout, exitCode: r.status });
  };
  return { top, root, put, run, has: (name) => existsSync(path.join(root, name)), text: (name) => readFileSync(path.join(root, name), 'utf8') };
}
const INDEX = '# Memory\n\n- [Tone](facts/tone.md): short answers\n- pets: has a cat\n- pets-food: buys it on Mondays\n- Lives in Oslo\n';
const FILES = { 'memory/index.md': INDEX, 'memory/facts/tone.md': 'Likes short answers.', 'memory/facts/pets.md': 'A cat, Miso.', 'memory/facts/pets-food.md': 'Mondays.', 'AGENTS.md': 'job', 'workspace/x.md': 'work' };

test('lists each file with its lines of the index, and the lines about no file by themselves', (t) => {
  const d = disk(t, FILES);
  assert.deepEqual(d.run(), {
    files: [
      { path: 'facts/pets-food.md', text: 'Mondays.', cut: false, lines: ['- pets-food: buys it on Mondays'] },
      { path: 'facts/pets.md', text: 'A cat, Miso.', cut: false, lines: ['- pets: has a cat'] },
      { path: 'facts/tone.md', text: 'Likes short answers.', cut: false, lines: ['- [Tone](facts/tone.md): short answers'] },
    ],
    lines: ['# Memory', '- Lives in Oslo'],
    more: false,
  });
  assert.equal(d.text('memory/index.md'), INDEX, 'looking changes nothing');
  assert.deepEqual(disk(t).run(), { files: [], lines: [], more: false });
  assert.deepEqual(disk(t).run({ all: true }), { files: [], lines: [], more: false });
});

test('forgetting a file takes its lines too, and nothing else; again is fine', (t) => {
  const d = disk(t, FILES);
  for (let i = 0; i < 2; i++) {
    const left = d.run({ file: 'facts/pets.md' });
    assert.deepEqual(left.files.map((f) => f.path), ['facts/pets-food.md', 'facts/tone.md']);
    assert.equal(d.text('memory/index.md'), INDEX.replace('- pets: has a cat\n', ''));
  }
  assert.deepEqual(d.run({ line: '- Lives in Oslo' }).lines, ['# Memory']);
  assert.equal(d.has('memory/facts/tone.md'), true);
  assert.deepEqual(readdirSync(path.join(d.root, 'memory')).sort(), ['facts', 'index.md'], 'no half-written index is left');
  assert.deepEqual(d.run({ file: 'gone/x.md' }).files.length, 2);
});

test('forgetting single lines: only those go, and a file with nothing but its heading left goes too', (t) => {
  const d = disk(t, { ...FILES, 'memory/facts/pets.md': '# Pets\nA cat, Miso.\n- allergic to dogs\n' });
  const parts = (...all) => d.run({ parts: all.map(([file, line]) => ({ file, line })) });
  parts(['facts/pets.md', '- allergic to dogs'], ['index.md', '- Lives in Oslo'], ['facts/gone.md', 'x'], ['facts/tone.md', 'not there']);
  assert.equal(d.text('memory/facts/pets.md'), '# Pets\nA cat, Miso.\n');
  assert.equal(d.text('memory/index.md'), INDEX.replace('- Lives in Oslo\n', ''));
  assert.equal(d.text('memory/facts/tone.md'), 'Likes short answers.');
  parts(['facts/pets.md', 'A cat, Miso.']);
  assert.equal(d.has('memory/facts/pets.md'), false);
  assert.ok(!d.text('memory/index.md').includes('has a cat'), 'its line of the index went with it');
  assert.ok(d.text('memory/index.md').includes('buys it on Mondays'));
  assert.deepEqual(readdirSync(path.join(d.root, 'memory/facts')).sort(), ['pets-food.md', 'tone.md'], 'no half-written file is left');
});

test('forgetting a line never writes through a link', (t) => {
  const d = disk(t, FILES);
  symlinkSync('../AGENTS.md', path.join(d.root, 'memory/link.md'));
  symlinkSync('../workspace', path.join(d.root, 'memory/work'));
  d.run({ parts: [{ file: 'link.md', line: 'job' }] });
  assert.throws(() => d.run({ parts: [{ file: 'work/x.md', line: 'work' }] }), /exited 1/);
  assert.deepEqual([d.text('AGENTS.md'), d.text('workspace/x.md')], ['job', 'work']);
});

test('forgetting a file never takes a line that is, or may be, about another', (t) => {
  const index = ['- [Old](old/topic.md): a', '- [New](memory/new/topic.md): b', '- topic: c', '- topic.md: d', '- both: old/x.md and new/y.md', '- [Gone](old/topic.md.bak): e', '- X marks it', '- x.md: f'];
  const d = disk(t, { 'memory/index.md': index.join('\n'), 'memory/old/topic.md': '1', 'memory/new/topic.md': '2', 'memory/old/x.md': '3', 'memory/new/y.md': '4' });
  const seen = d.run();
  assert.deepEqual(Object.fromEntries(seen.files.map((f) => [f.path, f.lines])), { 'new/topic.md': [index[1]], 'new/y.md': [], 'old/topic.md': [index[0]], 'old/x.md': [index[7]] });
  assert.deepEqual(seen.lines, [2, 3, 4, 5, 6].map((i) => index[i]));
  d.run({ file: 'old/topic.md' });
  assert.equal(d.text('memory/index.md'), index.slice(1).join('\n'));
  d.run({ line: '- topic: c' });
  assert.equal(d.text('memory/index.md'), index.toSpliced(2, 1).slice(1).join('\n'));
  assert.equal(d.has('memory/new/topic.md'), true);
});

test('a line that fits two files in different ways goes with neither', (t) => {
  const index = ['- old/topic.md, see also cat.md', '- cat.md and old/topic.md', '- dog: like cat.md', '- facts/dog.md: barks', '- Dog food on Mondays', '- old/topic.md', '- cat.md: Miso'];
  const d = disk(t, { 'memory/index.md': index.join('\n'), 'memory/old/topic.md': '1', 'memory/facts/cat.md': '2', 'memory/facts/dog.md': '3' });
  const seen = d.run();
  assert.deepEqual(Object.fromEntries(seen.files.map((f) => [f.path, f.lines])), { 'facts/cat.md': [index[6]], 'facts/dog.md': [index[3]], 'old/topic.md': [index[5]] });
  assert.deepEqual(seen.lines, [index[0], index[1], index[2], index[4]]);
  d.run({ file: 'old/topic.md' });
  assert.deepEqual(d.text('memory/index.md').split('\n'), index.toSpliced(5, 1), 'only its own line');
  d.run({ file: 'facts/cat.md' });
  assert.deepEqual(d.text('memory/index.md').split('\n'), [index[2], index[3], index[4]], 'what named only the two goes with the last of them; what may be about the dog stays');
});

test('a full index with many files still gives a whole answer', (t) => {
  const long = Array.from({ length: 30 }, (_, i) => `- a ${i} ${'\u0001'.repeat(1900)}`);
  const d = disk(t, { 'memory/index.md': long.join('\n') });
  for (let i = 0; i < 200; i++) d.put(`memory/${i}/a.md`, '\u0001'.repeat(4000));
  const from = Date.now();
  const r = d.run();
  assert.ok(Date.now() - from < 10_000, 'long lines take no long time');
  assert.deepEqual([r.files.length, r.lines.length], [200, 30]);
  assert.ok(JSON.stringify(r).length < 8e6);
});

test('forgetting everything empties memory/ and leaves the rest of the disk', (t) => {
  const d = disk(t, { ...FILES, 'memory/a/b/deep.txt': 'x', 'memory/.hidden': 'y' });
  assert.deepEqual(d.run().files.map((f) => f.path).slice(0, 2), ['.hidden', 'a/b/deep.txt']);
  assert.deepEqual(d.run({ all: true }), { files: [], lines: [], more: false });
  assert.deepEqual(readdirSync(path.join(d.root, 'memory')), []);
  assert.equal(d.text('AGENTS.md') + d.text('workspace/x.md'), 'jobwork');
});

test('a link the bot made is never followed, read or deleted through', (t) => {
  const d = disk(t, FILES);
  const secret = path.join(d.top, 'home');
  mkdirSync(secret);
  writeFileSync(path.join(secret, 'login.md'), 'SECRET');
  symlinkSync(path.join(secret, 'login.md'), path.join(d.root, 'memory/facts/link.md'));
  symlinkSync(secret, path.join(d.root, 'memory/away'));
  const seen = d.run();
  assert.deepEqual(seen.files.filter((f) => f.text === null).map((f) => f.path), ['away', 'facts/link.md']);
  assert.doesNotMatch(JSON.stringify(seen), /SECRET/);
  assert.throws(() => d.run({ file: 'away/login.md' }), /exited 1/);
  d.run({ file: 'facts/link.md' });
  assert.equal(d.has('memory/facts/link.md'), false);
  d.run({ all: true });
  assert.equal(d.has('memory/away'), false);
  assert.deepEqual(readdirSync(secret), ['login.md']);

  // The index, and memory itself.
  const e = disk(t, { 'memory/facts/a.md': 'a' });
  symlinkSync(path.join(secret, 'login.md'), path.join(e.root, 'memory/index.md'));
  assert.deepEqual(e.run().files.map((f) => [f.path, f.text]), [['facts/a.md', 'a'], ['index.md', null]]);
  e.run({ file: 'facts/a.md' });
  const f = disk(t);
  symlinkSync(secret, path.join(f.root, 'memory'));
  assert.deepEqual(f.run(), { files: [], lines: [], more: true });
  assert.throws(() => f.run({ line: 'x' }).files[0].path);
  assert.throws(() => f.run({ file: 'login.md' }).files[0].path);
  assert.deepEqual(f.run({ all: true }), { files: [], lines: [], more: false });
  assert.equal(readFileSync(path.join(secret, 'login.md'), 'utf8'), 'SECRET');
});

test('strange names, long files, a pipe and an index that is too long are shown as far as they can be', (t) => {
  const d = disk(t, { 'memory/index.md': `- ${'x'.repeat(3000)}\n`, 'memory/facts/a-(1)+[b].md': 'odd', 'memory/facts/$(touch oops).md': 'shell', 'memory/facts/long.md': 'y'.repeat(9000) });
  assert.equal(spawnSync('mkfifo', [path.join(d.root, 'memory/pipe')]).status, 0);
  const { files } = d.run();
  assert.deepEqual(files.map((f) => [f.path, f.text?.length ?? null, f.cut]), [['facts/$(touch oops).md', 5, false], ['facts/a-(1)+[b].md', 3, false], ['facts/long.md', 4000, true], ['index.md', 3003, false], ['pipe', null, false]]);
  for (const f of files) d.run(forgetting({ file: f.path }));
  assert.deepEqual(d.run(), { files: [], lines: [], more: false });
  for (let i = 0; i < 210; i++) d.put(`memory/facts/${i}.md`, 'z');
  const many = d.run();
  assert.deepEqual([many.files.length, many.more], [200, true]);
  assert.equal(d.run({ all: true }).more, false);
  assert.equal(statSync(d.root).isDirectory(), true);
});

test('a file that is no text says so; one cut in the middle of a character is text', (t) => {
  const d = disk(t, { 'memory/photo.bin': Buffer.from([0x89, 0x50, 0xff, 1]), 'memory/zero.md': 'a\0b', 'memory/long.md': `a${'é'.repeat(3000)}`, 'memory/ok.md': 'é' });
  assert.deepEqual(d.run().files.map((f) => [f.path, f.text?.length ?? null]), [['long.md', 2000], ['ok.md', 1], ['photo.bin', null], ['zero.md', null]]);
  d.put('memory/index.md', Buffer.from([0xff, 0xfe]));
  assert.deepEqual(d.run().files.find((f) => f.path === 'index.md').text, null);
  d.run({ file: 'ok.md' });
  assert.deepEqual([d.has('memory/ok.md'), d.has('memory/index.md')], [false, true]);
});

test('what to forget is checked before anything is asked of the sandbox', () => {
  for (const ok of [{ file: 'facts/a.md' }, { line: '- x' }, { all: true }]) assert.deepEqual(forgetting(ok), ok);
  for (const bad of [undefined, {}, { all: false }, { all: 'yes' }, { file: '' }, { file: '../AGENTS.md' }, { file: 'a/../../x' }, { file: '/etc/passwd' }, { file: 'a//b' }, { file: '.' }, { file: 'a\0b' }, { file: 5 }, { file: 'a/b/c/d/e/f/g' },
    { line: '' }, { line: 'a\nb' }, { line: 'x'.repeat(2001) }, { line: 'a', all: true }, { file: 'a', line: 'b' }]) assert.equal(forgetting(bad), null, JSON.stringify(bad));
});

test('an answer of the wrong shape is refused without quoting it, and strange fields are dropped', () => {
  for (const r of [{ stdout: 'PRIVATE', exitCode: 0 }, { stdout: '{}', exitCode: 0 }, { stdout: '{"files":[],"lines":[]}', exitCode: 1 }, { stdout: 'null', exitCode: 0 }]) {
    assert.throws(() => readMemory(r), (err) => !/PRIVATE/.test(err.message));
  }
  assert.deepEqual(readMemory({ exitCode: 0, stdout: JSON.stringify({ files: [{ path: 'a', text: 5, lines: [1, 'l'], x: 1 }, { path: 1 }, null], lines: ['b', {}], more: 'no' }) }),
    { files: [{ path: 'a', text: null, cut: false, lines: ['l'] }], lines: ['b'], more: false });
});

async function world(onRun, settle = { waitMs: 60, retryMs: 10, callMs: 30 }) {
  const api = createFakeArchil({ onRun });
  const { imageId } = await api.buildImage({ dockerfile: 'FROM x\n' });
  const store = createMemoryStore();
  const [userId, botId] = [randomUUID(), randomUUID()];
  store.addUser(userId);
  store.addBot(botId, userId);
  const prov = createProvisioner({ api, store, imageId, settle });
  await prov.provisionUser(userId);
  await prov.addBot(userId, botId);
  return { api, store, prov, userId, botId, runs: () => api.calls.filter((c) => c[0] === 'run') };
}
const EMPTY = '{"files":[],"lines":[],"more":0}';

test('botMemory: runs as the bots\' user in the owner\'s sandbox, on record meanwhile, with what is forgotten only on stdin', async () => {
  let during;
  const w = await world(async ({ argv }) => { if (argv[1] === 'start') during = await w.store.listLaunches(w.userId); return argv[1] === 'start' ? { stdout: EMPTY } : {}; });
  assert.deepEqual(await w.prov.botMemory(w.userId, w.botId, { line: 'PRIVATE' }), { files: [], lines: [], more: false });
  const [[, , argv, opts], end] = w.runs();
  assert.deepEqual([argv[0], argv[1], ...argv.slice(3, 7)], ['/opt/archie/bin/run-group', 'start', 'archie', 'env', 'node', '-e']);
  assert.equal(argv.at(-1), `/mnt/archil/bots/${w.botId}`);
  assert.doesNotMatch(argv.join(' '), /PRIVATE/);
  assert.match(opts.input, /PRIVATE/);
  assert.equal(end[2][1], 'end');
  assert.deepEqual(during.map((l) => [l.botId, l.runId]), [[w.botId, 'memory']]);
  assert.deepEqual(await w.store.listLaunches(w.userId), []);
  assert.ok(!w.api.calls.some((c) => c[0] === 'putFile'));
});

test('botMemory: a lost claim, somebody else\'s bot and one being deleted start nothing; a broken run stays on record', async () => {
  const w = await world(({ argv }) => (argv[1] === 'start' ? { stdout: EMPTY } : {}));
  await assert.rejects(w.prov.botMemory(w.userId, w.botId, null, { claim: async () => { throw new Error('signed out'); } }), /signed out/);
  const other = randomUUID();
  w.store.addUser(other);
  await assert.rejects(w.prov.botMemory(other, w.botId));
  assert.equal(w.runs().length, 0);
  assert.deepEqual(await w.store.listLaunches(w.userId), []);
  const { run } = w.api;
  w.api.run = async () => { throw new Error('socket closed'); };
  await assert.rejects(w.prov.botMemory(w.userId, w.botId), /socket closed/);
  assert.equal((await w.store.listLaunches(w.userId)).length, 1);
  await assert.rejects(w.prov.botMemory(w.userId, w.botId), UnresolvedRunError);
  w.api.run = run;
  assert.equal((await w.prov.botMemory(w.userId, w.botId)).more, false);
  assert.deepEqual(await w.store.listLaunches(w.userId), []);
});

test('all of a bot’s notes can be read, and written to another bot as they were', (t) => {
  const from = disk(t, { ...FILES, 'memory/facts/long.md': 'é'.repeat(60_000) });
  symlinkSync(path.join(from.root, 'AGENTS.md'), path.join(from.root, 'memory/link.md'));
  const { files, lines, more } = from.run(null, { whole: true });
  assert.deepEqual([lines, more, files.some((f) => f.cut)], [[], false, false]);
  assert.deepEqual(files.filter((f) => f.text !== null).map((f) => f.path).sort(), ['facts/long.md', 'facts/pets-food.md', 'facts/pets.md', 'facts/tone.md', 'index.md'], 'the index is one of them');
  assert.equal(files.find((f) => f.path === 'facts/long.md').text.length, 60_000);
  assert.doesNotMatch(JSON.stringify(files), /"job"/, 'nothing through a link');

  const write = writing(files.filter((f) => f.text !== null).map((f) => ({ file: f.path, text: f.text })));
  for (const to of [disk(t), disk(t, { 'memory/old.md': 'from before', 'memory/facts/tone.md': 'old', 'AGENTS.md': 'job', 'workspace/x': 'y' })]) {
    to.run(write);
    assert.deepEqual([to.text('memory/index.md'), to.text('memory/facts/long.md').length, to.text('memory/facts/tone.md')], [INDEX, 60_000, 'Likes short answers.']);
    assert.equal(to.has('memory/old.md'), false, 'what was there is gone');
    assert.equal(statSync(path.join(to.root, 'memory/index.md')).mode & 0o777, 0o600);
    if (to.has('AGENTS.md')) assert.deepEqual([to.text('AGENTS.md'), to.text('workspace/x')], ['job', 'y']);
  }
});

test('too many notes for a file are said to be more, and none is cut without a word', (t) => {
  const d = disk(t, Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`memory/${i}.md`, 'x'.repeat(300_000)])));
  const { files, more } = d.run(null, { whole: true });
  assert.ok(files.reduce((n, f) => n + (f.text?.length ?? 0), 0) <= 1_000_000);
  assert.ok(more || files.some((f) => f.cut || f.text === null));
});

test('notes are written only inside the bot’s memory', (t) => {
  const d = disk(t);
  mkdirSync(path.join(d.top, 'other'));
  symlinkSync(path.join(d.top, 'other'), path.join(d.root, 'memory'));
  assert.throws(() => d.run({ write: [{ file: 'a.md', text: 'x' }] }));
  assert.deepEqual(readdirSync(path.join(d.top, 'other')), []);
  const note = (file, text = 'x') => ({ file, text });
  for (const bad of [null, 'x', [null], [note('../a')], [note('/a')], [note('a/../../b')], [note('')], [note('a//b')], [note('.')], [note('a\nb')], [note('a\u202eb')], [note('x'.repeat(201))], [note('a', 5)], [note('a', 'x\0')],
    [note('a'), note('a')], [note('a'), note('a/b')], [note('a/b'), note('a')], [note('a', 'é'.repeat(500_001))], Array.from({ length: 201 }, (_, i) => note(`${i}`))]) assert.equal(writing(bad), null, JSON.stringify(bad)?.slice(0, 60));
  assert.deepEqual(writing([{ ...note('a/b.md'), more: 1 }]), { write: [note('a/b.md')] });
  assert.deepEqual(writing([]), { write: [] });
});

test('one more note: its file and its line of the index, once, and the rest stays as it was', (t) => {
  const add = { file: 'facts/told-2027-01-01-ab.md', text: '# Told\n\nThe demo is on Friday\n', line: '- [Told 2027-01-01](facts/told-2027-01-01-ab.md): The demo is on Friday' };
  const d = disk(t, { ...FILES, 'runs/.undo/1/memory/index.md': 'earlier' });
  for (let i = 0; i < 2; i++) assert.deepEqual(d.run({ add }).files.find((f) => f.path === add.file), { path: add.file, text: add.text, cut: false, lines: [add.line] });
  assert.equal(d.text('memory/index.md'), `${INDEX}${add.line}\n`);
  assert.equal(d.text('memory/facts/pets.md'), 'A cat, Miso.');
  assert.ok(d.has('runs/.undo/1/memory/index.md'), 'nothing was forgotten, so the earlier states stay');
  assert.ok(!JSON.stringify(d.run(forgetting({ file: add.file }))).includes('Friday'), 'and it can be forgotten like any other');

  const empty = disk(t);
  empty.run({ add });
  assert.equal(empty.text('memory/index.md'), `# Memory\n${add.line}\n`);
  const full = disk(t, { 'memory/index.md': 'x'.repeat(64 * 1024) });
  assert.ok(!full.run({ add }).files.some((f) => f.lines.includes(add.line)));
  assert.ok(!full.has(`memory/${add.file}`), 'no note that nothing leads to');
  const linked = disk(t);
  mkdirSync(path.join(linked.top, 'other'));
  mkdirSync(path.join(linked.root, 'memory'));
  symlinkSync(path.join(linked.top, 'other'), path.join(linked.root, 'memory/facts'));
  assert.throws(() => linked.run({ add }));
  assert.deepEqual(readdirSync(path.join(linked.top, 'other')), []);
});
