// What a bot remembers: the files in memory/ on its own disk (runtime-cc/src/prompt.js tells it how to keep them). They are
// read and deleted for its owner by one small program inside their own sandbox, as the user bots run as: not through an exec
// on the disk, because a sleeping sandbox that has the disk mounted can lose writes when something else connects to it.
import { RUN_USER } from './names.js';
import { FINISH } from './undo-files.js';

const LIMITS = Object.freeze({ files: 200, text: 4000, total: 1_000_000, index: 64 * 1024, line: 2000, depth: 6, entries: 5000 });
/** To take a bot's notes along: each file whole, as long as all of them fit. No index is that small, so index.md comes as a file like the others. */
const WHOLE = Object.freeze({ ...LIMITS, text: LIMITS.total, index: 0 });

/**
 * The program. Runs in the sandbox by its source text, so it uses nothing from outside itself.
 *
 * The bot wrote these files, and may be running meanwhile, so no name on the disk is trusted to stay what it was. Each
 * folder is opened by itself without following a link, and what is in it is reached through that open folder. A link
 * planted anywhere is therefore never followed: it can be listed and deleted, but not what it points to. This keeps out
 * accidents and other disks, not the bot itself: it is the same user on the same disk, so it can copy or move its own work
 * files into memory/ (or link them there), and those are then shown to its owner, or deleted for them, like any other note.
 *
 * forget: null (only look), { file }, { line }, { parts: [{ file, line }] } (single lines of notes, the index too), { all: true }, or
 * { write: [{ file, text }] }: these files instead of what is there, for a new bot made from a file, or { add: { file, text, line } }: one more
 * note and its line of the index, which is made if there is none. Always answers with what is there afterwards.
 */
/* c8 ignore start */
function program(fs, root, forget, max) {
  const { O_RDONLY, O_WRONLY, O_CREAT, O_EXCL, O_DIRECTORY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  const at = (fd, name) => `/proc/self/fd/${fd}/${name}`;
  const using = (fd, fn) => { try { return fn(fd); } finally { fs.closeSync(fd); } };
  const folder = (fd, name, fn) => using(fs.openSync(at(fd, name), O_RDONLY | O_DIRECTORY | O_NOFOLLOW), fn);
  const gone = (err) => { if (err.code !== 'ENOENT') throw err; };
  const unlink = (fd, name) => { try { fs.unlinkSync(at(fd, name)); } catch (err) { gone(err); } };
  /** The start of a regular file (its text is null if it holds something else than text), or null for anything else. */
  const read = (fd, name, most) => {
    let file;
    try { file = fs.openSync(at(fd, name), O_RDONLY | O_NOFOLLOW | O_NONBLOCK); } catch { return null; }
    return using(file, () => {
      const s = fs.fstatSync(file);
      if (!s.isFile()) return null;
      const bytes = Buffer.alloc(most);
      let n = 0;
      for (let got; n < most && (got = fs.readSync(file, bytes, n, most - n, null)) > 0;) n += got;
      let text = null;
      // As a stream, so that a character cut in two at the end is left out and not taken for no text.
      try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, n), { stream: s.size > n }); } catch { /* no text */ }
      return { text: text?.includes('\0') ? null : text, cut: s.size > n, mode: s.mode & 0o777 };
    });
  };
  /** The index as its lines. One that is too long, has a line too long to send back, or is no text file, is no index but a file like the others. */
  const index = (memory) => {
    const f = read(memory, 'index.md', max.index);
    const lines = f && !f.cut && f.text !== null ? f.text.split('\n') : null;
    return lines?.every((l) => l.length <= max.line) ? { lines, mode: f.mode } : null;
  };
  const save = (memory, as, lines, mode) => {
    const name = `.index-${process.pid}-${Date.now()}`;
    using(fs.openSync(at(memory, name), O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, mode), (fd) => {
      try {
        fs.writeFileSync(fd, lines.join('\n'));
        fs.fsyncSync(fd);
        fs.renameSync(at(memory, name), at(memory, as));
      } catch (err) { unlink(memory, name); throw err; }
    });
  };
  /**
   * Which file each line of the index is about: Map(line -> path). It fits a file by the file's path, by its name alone, or
   * by starting with its name without .md (which counts only for a file no line names). A line that fits any second file,
   * in whatever way, is about none of them: it is shown by itself, so that forgetting one file never takes what the index
   * says about another.
   */
  const about = (lines, paths) => {
    const plain = (t) => t.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');
    const naming = (t) => new RegExp(`(?:(?<![\\p{L}\\p{N}_./-])|(?<=(?<![\\p{L}\\p{N}_./-])\\./)|(?<=(?<![\\p{L}\\p{N}_.-])memory/))${plain(t)}(?![\\p{L}\\p{N}_/-]|\\.[\\p{L}\\p{N}])`, 'u');
    const starting = (t) => new RegExp(`^\\s*(?:[-*+]\\s+)?[\`*_[("']*${plain(t)}(?![\\p{L}\\p{N}_-])`, 'iu');
    const one = new Map(); // null: fits several
    const claim = (line, path, sure) => { one.set(line, one.has(line) && one.get(line)?.path !== path ? null : { path, sure: sure || !!one.get(line)?.sure }); };
    for (const path of paths) {
      const base = path.split('/').at(-1);
      const stem = base.replace(/\.md$/, '');
      const near = lines.filter((l) => l.toLowerCase().includes(stem.toLowerCase()));
      const names = [naming(path), naming(base)];
      const named = near.filter((l) => names.some((re) => re.test(l)));
      for (const l of named) claim(l, path, true);
      if (stem) for (const l of near.filter((x) => starting(stem).test(x))) claim(l, path, !named.length);
    }
    for (const [line, file] of one) {
      if (file?.sure) one.set(line, file.path); else one.delete(line);
    }
    return one;
  };
  let entries = 0;
  let more = 0;
  /** Calls each(fd, name, path) for everything that is no folder; emptied(fd, name) after each folder. */
  const walk = (fd, path, depth, each, emptied) => {
    for (const name of fs.readdirSync(at(fd, '.')).sort()) {
      if (++entries > max.entries) { more++; return; }
      let s;
      try { s = fs.lstatSync(at(fd, name)); } catch { more++; continue; } // just gone, or a name that is no text
      if (!s.isDirectory()) { each(fd, name, path + name); continue; }
      if (depth >= max.depth) { more++; continue; }
      let sub;
      try { sub = fs.openSync(at(fd, name), O_RDONLY | O_DIRECTORY | O_NOFOLLOW); } catch { more++; continue; }
      using(sub, () => walk(sub, `${path}${name}/`, depth + 1, each, emptied));
      emptied?.(fd, name);
    }
  };

  const list = (memory) => {
    entries = 0;
    more = 0;
    let room = max.total;
    const lines = index(memory)?.lines;
    const files = [];
    const paths = [];
    walk(memory, '', 1, (fd, name, path) => {
      if (path === 'index.md' && lines) return;
      paths.push(path);
      if (files.length >= max.files) { more++; return; }
      const f = read(fd, name, Math.min(max.text, room));
      room -= f?.text ? Buffer.byteLength(f.text) : 0;
      files.push({ path, text: f ? f.text : null, cut: !!f?.cut, lines: [] });
    });
    const whose = about(lines ?? [], paths);
    const left = [];
    for (const l of new Set(lines ?? [])) {
      if (l.trim()) (files.find((f) => f.path === whose.get(l))?.lines ?? left).push(l);
    }
    return { files, lines: left, more };
  };
  /** Puts a file where nothing is yet, and makes the folders above it. */
  const put = (memory, file, text) => {
    const steps = file.split('/');
    const last = steps.pop();
    const down = (fd, [next, ...rest]) => {
      if (next === undefined) { using(fs.openSync(at(fd, last), O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600), (out) => { fs.writeFileSync(out, text); fs.fsyncSync(out); }); return; }
      try { fs.mkdirSync(at(fd, next), 0o700); } catch (err) { if (err.code !== 'EEXIST') throw err; }
      folder(fd, next, (sub) => down(sub, rest));
    };
    down(memory, steps);
  };
  const add = (memory, { file, text, line }) => {
    try { put(memory, 'index.md', '# Memory\n'); } catch (err) { if (err.code !== 'EEXIST') throw err; }
    const now = index(memory);
    if (!now || Buffer.byteLength(now.lines.join('\n')) + Buffer.byteLength(line) + 2 > max.index) return; // no index to add to: the answer shows that the line isn't there
    try { put(memory, file, text); } catch (err) { if (err.code !== 'EEXIST') throw err; } // there from an earlier try
    if (now.lines.includes(line)) return;
    while (now.lines.length && !now.lines.at(-1).trim()) now.lines.pop();
    save(memory, 'index.md', [...now.lines, line, ''], now.mode);
  };
  const drop = (memory) => {
    if (forget.add) { add(memory, forget.add); return; }
    if (forget.all || forget.write) {
      walk(memory, '', 1, (fd, name) => unlink(fd, name), (fd, name) => { try { fs.rmdirSync(at(fd, name)); } catch { /* something is still in it: it is listed */ } });
      for (const { file, text } of forget.write ?? []) put(memory, file, text);
      return;
    }
    if (forget.parts) {
      for (const file of new Set(forget.parts.map((p) => p.file))) {
        const out = new Set(forget.parts.filter((p) => p.file === file).map((p) => p.line));
        const steps = file.split('/');
        const last = steps.pop();
        let empty = false;
        const down = (fd, [next, ...rest]) => {
          if (next !== undefined) { folder(fd, next, (sub) => down(sub, rest)); return; }
          const f = read(fd, last, max.index);
          if (!f || f.cut || f.text === null) return; // it is still listed afterwards, so the owner is told
          const lines = f.text.split('\n');
          const left = lines.filter((l) => !out.has(l));
          if (left.length === lines.length) return;
          empty = file !== 'index.md' && !left.some((l) => l.trim() && !/^\s*#/.test(l));
          if (!empty) save(fd, last, left, f.mode);
        };
        try { down(memory, steps); } catch (err) { gone(err); }
        if (empty) remove(memory, { file }); // nothing but a heading is left: its lines of the index go with it
      }
      return;
    }
    remove(memory, forget);
  };
  const remove = (memory, forget) => {
    const now = index(memory);
    let out = [forget.line];
    if (forget.file !== undefined) {
      const steps = forget.file.split('/');
      const last = steps.pop();
      const down = (fd, [next, ...rest]) => (next === undefined ? unlink(fd, last) : folder(fd, next, (sub) => down(sub, rest)));
      const paths = [];
      walk(memory, '', 1, (fd, name, path) => { if (path !== 'index.md') paths.push(path); });
      const whose = about(now?.lines ?? [], paths);
      out = [...whose.keys()].filter((l) => whose.get(l) === forget.file);
      try { down(memory, steps); } catch (err) { gone(err); }
    }
    const left = now?.lines.filter((l) => !out.includes(l));
    if (now && left.length < now.lines.length) save(memory, 'index.md', left, now.mode);
  };

  /**
   * The memory in every earlier state that is kept (undo-files.js) goes with whatever is forgotten. After what is there now, so a copy
   * that starts later has nothing left to copy. A copy may be made meanwhile, and a state may get another name between being listed and
   * being looked at: it is over when none has a memory and the names are still the same afterwards. No name is ever used twice but .new,
   * which is there before anything is copied into it.
   */
  const dropEarlier = (disk) => {
    const there = (fd, name) => { try { fs.lstatSync(at(fd, name)); return true; } catch (err) { gone(err); return false; } };
    try {
      folder(disk, 'runs', (runs) => folder(runs, '.undo', (points) => {
        fs.rmSync(at(points, '.put'), { recursive: true, force: true }); // of a restore that was cut off before it began; none is on now
        const names = () => fs.readdirSync(at(points, '.')).sort();
        for (let round = 0; round < 200; round++) {
          const all = names();
          const left = all.filter((name) => there(points, `${name}/memory`));
          if (!left.length && names().join('/') === all.join('/')) return;
          for (const name of left) {
            try {
              folder(points, name, (point) => {
                unlink(point, 'files.json');
                fs.rmSync(at(point, 'memory'), { recursive: true, force: true });
                if (!there(point, 'workspace')) fs.rmdirSync(at(points, name));
              });
            } catch (err) { if (err.code !== 'ENOTEMPTY') gone(err); } // being written to: again
          }
        }
        throw new Error('the earlier states keep coming');
      }));
    } catch (err) { gone(err); }
  };
  const now = using(fs.openSync(root, O_RDONLY | O_DIRECTORY), (disk) => {
    let memory;
    if (forget?.write || forget?.add) { try { fs.mkdirSync(at(disk, 'memory'), 0o700); } catch (err) { if (err.code !== 'EEXIST') throw err; } }
    try { memory = fs.openSync(at(disk, 'memory'), O_RDONLY | O_DIRECTORY | O_NOFOLLOW); } catch (err) {
      if (err.code === 'ENOENT') return { files: [], lines: [], more: 0 };
      if (!['ELOOP', 'ENOTDIR'].includes(err.code)) throw err;
      if (forget?.write || forget?.add) throw err;
      if (!forget?.all) return { files: [], lines: [], more: 1 }; // memory itself is a link or a file
      unlink(disk, 'memory');
      return { files: [], lines: [], more: 0 };
    }
    return using(memory, () => {
      if (forget) drop(memory);
      return list(memory);
    });
  });
  if (forget && !forget.add) using(fs.openSync(root, O_RDONLY | O_DIRECTORY), dropEarlier);
  return now;
}
/* c8 ignore stop */

const SOURCE = `const fs = require('node:fs');
const { forget, max } = JSON.parse(fs.readFileSync(0, 'utf8'));
(${FINISH})(fs, process.argv[1]);
process.stdout.write(JSON.stringify((${program})(fs, process.argv[1], forget, max)));`;

const isText = (s, most) => typeof s === 'string' && s.length > 0 && s.length <= most;

const isPath = (file) => {
  if (!isText(file, 4096) || file.includes('\0')) return false;
  const steps = file.split('/');
  return steps.length <= LIMITS.depth && steps.every((s) => s && s !== '.' && s !== '..');
};

/** What the owner asked to forget, checked: { file }, { line } or { all: true }. null when it is none of them. */
export function forgetting({ file, line, all } = {}) {
  if ([file, line, all].filter((x) => x !== undefined).length !== 1) return null;
  if (all !== undefined) return all === true ? { all } : null;
  if (line !== undefined) return isText(line, LIMITS.line) && !line.includes('\n') ? { line } : null;
  return isPath(file) ? { file } : null;
}

/** The notes for a new bot, checked: { write }, or null when they are no notes: as many and as long as could be taken along, each at a path of its own. */
export function writing(notes) {
  if (!Array.isArray(notes) || notes.length > LIMITS.files) return null;
  const files = new Set();
  let size = 0;
  for (const n of notes) {
    if (!isPath(n?.file) || /\p{C}/u.test(n.file) || n.file.split('/').some((s) => Buffer.byteLength(s) > 200) || typeof n.text !== 'string' || n.text.includes('\0') || files.has(n.file)) return null;
    size += Buffer.byteLength(n.text);
    files.add(n.file);
  }
  const inFile = (f) => f.split('/').some((_, i, steps) => i > 0 && files.has(steps.slice(0, i).join('/')));
  return size <= LIMITS.total && ![...files].some(inFile) ? { write: notes.map(({ file, text }) => ({ file, text })) } : null;
}

/** The command (as RUN_USER) and what goes in on its stdin. What a bot remembers is never in the command itself. */
export const memoryArgv = (botPath) => [RUN_USER.name, 'env', 'node', '-e', SOURCE, botPath];
export const memoryInput = (forget = null, { whole = false } = {}) => JSON.stringify({ forget, max: whole ? WHOLE : LIMITS });

/** The program's answer. It comes out of the sandbox, so only what has the right shape is passed on. */
export function readMemory({ stdout, exitCode }) {
  let r;
  try { r = exitCode === 0 ? JSON.parse(stdout) : null; } catch { /* said below, without what it was */ }
  if (!Array.isArray(r?.files) || !Array.isArray(r.lines)) throw new Error(`looking at a bot's memory exited ${exitCode}`);
  const texts = (a) => (Array.isArray(a) ? a.filter((x) => typeof x === 'string') : []);
  return {
    files: r.files.slice(0, LIMITS.files).filter((f) => typeof f?.path === 'string')
      .map((f) => ({ path: f.path, text: typeof f.text === 'string' ? f.text : null, cut: f.cut === true, lines: texts(f.lines) })),
    lines: texts(r.lines),
    more: r.more > 0,
  };
}
