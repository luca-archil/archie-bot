// Undo: earlier states of a bot's memory/ and workspace/, kept on its own disk under runs/.undo/, where the bot can read but
// not write (runtime-cc/src/settings.js). Not Archil's checkpoints: a single one of those can't be deleted, and then
// "forget" would no longer be true. Forgetting drops the memory of every point here (memory-files.js).
import { RUN_USER } from './names.js';

/** points, days: how many are kept, and how long. files, bytes: more than that in a folder, and it isn't kept. copyMs: the longest a run waits for its files to be copied. */
export const UNDO_LIMITS = Object.freeze({ points: 10, days: 7, files: 2000, bytes: 50 * 1024 * 1024, copyMs: 4000, look: 10_000, paths: 100 });
/** The copy before a run is ended after this, whatever it is doing, and the run goes on without it. */
const KEEP_S = 8;
const POINT_RE = /^(\d{13})-([A-Za-z0-9._-]{1,128})$/;

/**
 * The program. Runs in the sandbox by its source text, so it uses nothing from outside itself. No run of this bot is on
 * meanwhile, so the folders hold still; but the bot made what is in them, so no link is ever followed, only copied as a link.
 *
 * ask: { finish: true } or { keep: runId } before a run; { list: true }; { look: point } what going back to it would change, and `seen`;
 * { undo: point, seen }, which only looks when that is no longer what it would change.
 * A point is a folder <when, ms>-<run id>, or <when>-undo for what an undo replaced. In it are memory/ and workspace/ (one that
 * could not be kept is missing) and files.json, by which the next copy knows what hasn't changed.
 */
/* c8 ignore start */
/**
 * Brings a restore that was cut off to its end, before anything looks at or writes to the bot's files. .going is there from the
 * moment all copies are ready: new/ (what goes in), old/ (what was there) and plan.json ({ parts }). It only goes forward, and two
 * may do it at once: a part's folder moves out only if it was there before new/ was seen to still have that part, so it is never
 * the new one, and a name that has something in it is never taken by a rename.
 */
function finishUndo(fs, root) {
  const store = `${root}/runs/.undo`;
  const going = `${store}/.going`;
  const stat = (p) => { try { return fs.lstatSync(p); } catch (err) { if (err.code !== 'ENOENT') throw err; return null; } };
  for (const p of [`${root}/runs`, store]) if (!stat(p)?.isDirectory()) return;
  for (let round = 0; round < 50; round++) {
    if (!stat(going)) return;
    try {
      if (!stat(`${going}/old`)) { fs.rmSync(going, { recursive: true, force: true }); continue; } // all done but this
      const { parts } = JSON.parse(fs.readFileSync(`${going}/plan.json`, 'utf8'));
      for (const part of parts) {
        const live = `${root}/${part}`;
        const s = stat(live);
        const holds = s && (!s.isDirectory() || fs.readdirSync(live).length > 0);
        if (!stat(`${going}/new/${part}`)) continue;
        if (holds) fs.renameSync(live, `${going}/old/${part}`);
        fs.renameSync(`${going}/new/${part}`, live);
      }
      for (const part of parts) if (!stat(`${going}/old/${part}`)) fs.mkdirSync(`${going}/old/${part}`, { mode: 0o700 });
      fs.renameSync(`${going}/old`, `${store}/${Date.now()}-undo`); // what was there is a point of its own, so this can be undone too
    } catch (err) { if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(err.code)) throw err; } // somebody else was at the same step
  }
  throw new Error('a restore could not be finished');
}

function program(fs, root, ask, max, finish, hash) {
  const { O_RDONLY, O_WRONLY, O_CREAT, O_EXCL, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  const PARTS = ['memory', 'workspace'];
  const store = `${root}/runs/.undo`;
  const began = Date.now();
  const stat = (p) => { try { return fs.lstatSync(p, { bigint: true }); } catch (err) { if (err.code !== 'ENOENT') throw err; return null; } };
  const isFolder = (p) => !!stat(p)?.isDirectory();
  const wipe = (p) => fs.rmSync(p, { recursive: true, force: true });
  const points = () => (isFolder(`${root}/runs`) && isFolder(store) ? fs.readdirSync(store).filter((n) => /^\d{13}-/.test(n) && isFolder(`${store}/${n}`)).sort().reverse() : []);
  const prune = () => {
    const oldest = Date.now() - max.days * 86_400_000;
    points().forEach((n, i) => { if (i >= max.points || Number(n.slice(0, 13)) < oldest) wipe(`${store}/${n}`); });
  };
  const list = () => { prune(); return { points: points().map((id) => ({ id, memory: isFolder(`${store}/${id}/memory`), files: isFolder(`${store}/${id}/workspace`) })) }; };

  /** What is in a folder: { path: 'd…' | 'l…' | 'f…' }, a folder before what is in it, with what changes when it is written to. null: more than most files or bytes. */
  const scan = (top, most, bytes = Infinity) => {
    const found = Object.create(null);
    let n = 0;
    const down = (dir, path) => {
      for (const name of fs.readdirSync(dir).sort()) {
        if (++n > most) return false;
        const p = `${dir}/${name}`;
        const s = fs.lstatSync(p, { bigint: true });
        if (s.isDirectory()) {
          found[path + name] = `d${s.mode & 0o777n}`;
          if (!down(p, `${path}${name}/`)) return false;
        } else if (s.isSymbolicLink()) found[path + name] = `l${fs.readlinkSync(p)}`;
        else if (s.isFile()) {
          if ((bytes -= Number(s.size)) < 0) return false;
          found[path + name] = `f${s.size}:${s.mode & 0o777n}:${s.mtimeNs}:${s.ctimeNs}`;
        }
      }
      return true;
    };
    return !isFolder(top) || down(top, '') ? found : null;
  };
  const copy = (from, to, until) => {
    const a = fs.openSync(from, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    try {
      const s = fs.fstatSync(a);
      const b = fs.openSync(to, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600);
      try {
        const chunk = Buffer.alloc(1 << 20);
        for (let n; (n = fs.readSync(a, chunk, 0, chunk.length, null)) > 0;) {
          if (Date.now() > until) throw Object.assign(new Error('too slow'), { code: 'SLOW' });
          for (let w = 0; w < n;) w += fs.writeSync(b, chunk, w, n - w);
        }
        fs.fchmodSync(b, s.mode & 0o777);
        fs.futimesSync(b, s.atime, s.mtime);
      } finally { fs.closeSync(b); }
    } finally { fs.closeSync(a); }
  };
  /** Copies a folder as scan found it. same: a folder that has the unchanged ones already, and which they are. */
  const tree = (from, to, found, { until = Infinity, same } = {}) => {
    fs.mkdirSync(to, { mode: 0o700 });
    const modes = [];
    for (const [path, is] of Object.entries(found)) {
      const target = `${to}/${path}`;
      if (Date.now() > until) throw Object.assign(new Error('too slow'), { code: 'SLOW' });
      if (is[0] === 'd') { fs.mkdirSync(target, { mode: 0o700 }); modes.push([target, Number(is.slice(1))]); continue; }
      if (is[0] === 'l') { fs.symlinkSync(is.slice(1), target); continue; }
      if (same?.found[path] === is) { try { fs.linkSync(`${same.top}/${path}`, target); continue; } catch { /* then its own copy */ } }
      copy(`${from}/${path}`, target, until);
    }
    for (const [target, mode] of modes.reverse()) fs.chmodSync(target, mode | 0o700); // always one we can clear away again
  };

  const keep = (run) => {
    for (const p of [`${root}/runs`, store]) {
      if (!stat(p)) fs.mkdirSync(p, { mode: 0o700 });
      if (!isFolder(p)) return;
    }
    const [last] = points();
    if (points().some((n) => n.slice(14) === run)) return; // tried again, or a second round: how it was before the first stays
    const fresh = `${store}/.new`;
    wipe(fresh);
    fs.mkdirSync(fresh, { mode: 0o700 }); // before anything is looked at: whoever forgets something meanwhile finds it, and clears it
    try {
      let had = {};
      try { had = JSON.parse(fs.readFileSync(`${store}/${last}/files.json`, 'utf8')); } catch { /* none, or one that lost some: all is copied */ }
      const until = began + max.copyMs;
      const now = {};
      for (const part of PARTS) {
        const top = `${root}/${part}`;
        const s = stat(top);
        try { now[part] = !s || s.isDirectory() ? scan(top, max.files, max.bytes) : null; } catch { now[part] = null; }
      }
      if (last && JSON.stringify(now) === JSON.stringify(had)) { // nothing was written since: it is how things were before this run, too
        fs.renameSync(`${store}/${last}`, `${store}/${Date.now()}-${run}`);
        return;
      }
      for (const part of PARTS) {
        if (!now[part]) continue;
        try { tree(`${root}/${part}`, `${fresh}/${part}`, now[part], { until, same: had[part] && { found: had[part], top: `${store}/${last}/${part}` } }); } catch (err) {
          if (part === 'memory' || err.code !== 'SLOW') throw err;
          wipe(`${fresh}/${part}`);
          now[part] = null;
        }
      }
      if (!PARTS.some((part) => now[part])) return;
      fs.writeFileSync(`${fresh}/files.json`, JSON.stringify(now), { flag: 'wx', mode: 0o600 });
      fs.renameSync(fresh, `${store}/${Date.now()}-${run}`);
    } finally {
      wipe(fresh);
      prune();
    }
  };

  const equal = (a, b) => {
    const open = (p) => fs.openSync(p, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    const [x, y] = [Buffer.alloc(1 << 20), Buffer.alloc(1 << 20)];
    const fa = open(a);
    try {
      const fb = open(b);
      try {
        const fill = (fd, into) => { let n = 0; for (let got; n < into.length && (got = fs.readSync(fd, into, n, into.length - n, null)) > 0;) n += got; return n; };
        for (;;) {
          const [n, m] = [fill(fa, x), fill(fb, y)];
          if (n !== m || x.compare(y, 0, m, 0, n) !== 0) return false;
          if (n < x.length) return true;
        }
      } finally { fs.closeSync(fb); }
    } finally { fs.closeSync(fa); }
  };
  // A file's 'f' and size; and what one may do with it as going back leaves it: a copy of a folder is always open to its owner.
  const [size, mode] = [(is) => is.split(':', 1)[0], (is) => (is[0] === 'd' ? Number(is.slice(1)) | 0o700 : Number(is.split(':', 2)[1]))];
  /**
   * What going back to a point would put where, and over what: { parts: [[part, then, now]], seen }. seen is all of that in one word:
   * when it is another one, the owner has not seen what would change. Of the point without when its files were last touched, as a later
   * point that shares one changes that.
   */
  const view = (point) => {
    const parts = PARTS.filter((part) => isFolder(`${store}/${point}/${part}`)).map((part) => [part, scan(`${store}/${point}/${part}`, Infinity), scan(`${root}/${part}`, Infinity)]);
    return { parts, seen: hash(JSON.stringify(parts.map(([part, then, now]) => [part, Object.entries(then).map(([path, is]) => [path, is[0] === 'f' ? is.slice(0, is.lastIndexOf(':')) : is]), now]))) };
  };
  /**
   * All of it, seen too, is of one view. The bot may be working: when something changed meanwhile it looks again, and if that goes on, the
   * last view is what is shown; going back then finds that it is another one. null: the point is gone.
   */
  const look = (point) => {
    for (let left = 5; ; left--) {
      try {
        const one = view(point);
        if (!one.parts.length) return null;
        const out = compare(point, one);
        if (left === 1 || view(point).seen === one.seen) return out;
      } catch (err) { if (left === 1 || !['ENOENT', 'ENOTDIR', 'ELOOP'].includes(err.code)) throw err; } // gone, or something else now
    }
  };
  const compare = (point, { parts, seen }) => {
    const has = (part) => parts.some(([p]) => p === part);
    const out = { back: [], older: [], away: [], counts: { back: 0, older: 0, away: 0 }, more: false, memory: has('memory'), files: has('workspace'), seen };
    /** A folder is only named when nothing in it is, so a whole one that is gone doesn't count twice. */
    const parents = (all) => new Set(Object.keys(all).map((p) => p.slice(0, Math.max(0, p.lastIndexOf('/')))));
    const add = (what, path) => { out.counts[what]++; if (out[what].length < max.paths) out[what].push(path); };
    for (const [part, then, now] of parts) {
      if (Math.max(Object.keys(then).length, Object.keys(now).length) > max.look) { out.more = true; continue; }
      const [had, holds] = [parents(then), parents(now)];
      for (const [path, is] of Object.entries(then)) {
        const [name, has] = [`${part}/${path}`, now[path]];
        if (is[0] === 'd') {
          if (has?.[0] !== 'd') { if (!had.has(path)) add('back', `${name}/`); } else if (mode(is) !== mode(has)) add('older', `${name}/`);
        } else if (!has || has[0] === 'd') add('back', name);
        else if (is[0] === 'l' ? has !== is : size(is) !== size(has) || mode(is) !== mode(has) || !equal(`${store}/${point}/${name}`, `${root}/${name}`)) add('older', name);
      }
      for (const [path, is] of Object.entries(now)) {
        if (is[0] === 'd' ? then[path]?.[0] !== 'd' && !holds.has(path) : !then[path] || then[path][0] === 'd') add('away', `${part}/${path}${is[0] === 'd' ? '/' : ''}`);
      }
    }
    return out;
  };

  const undo = (point) => {
    const ready = `${store}/.put`;
    wipe(ready);
    for (const p of ['', '/new', '/old']) fs.mkdirSync(ready + p, { mode: 0o700 });
    const parts = PARTS.filter((part) => isFolder(`${store}/${point}/${part}`));
    // Real copies, never links: the bot writes to these again, and the point stays as it is.
    for (const part of parts) tree(`${store}/${point}/${part}`, `${ready}/new/${part}`, scan(`${store}/${point}/${part}`, Infinity));
    fs.writeFileSync(`${ready}/plan.json`, JSON.stringify({ parts }), { flag: 'wx', mode: 0o600 });
    fs.renameSync(ready, `${store}/.going`); // from here on it is done, by this or by whatever comes next
    finish(fs, root);
  };

  finish(fs, root);
  if (ask.finish) return {};
  if (ask.keep !== undefined) { keep(ask.keep); return {}; }
  const point = ask.look ?? ask.undo;
  prune(); // one that is too old can't be gone back to either
  if (point !== undefined && !points().includes(point)) return { ...list(), gone: true };
  if (point !== undefined && (ask.undo === undefined || view(point).seen !== ask.seen)) {
    const changes = look(point);
    return changes ? { changes } : { ...list(), gone: true };
  }
  if (ask.undo !== undefined) undo(point);
  return list();
}
/* c8 ignore stop */

const short = (fn) => fn.toString().replace(/^ *\/\*\*[^]*?\*\/\n/gm, '').replace(/^ +/gm, '');
/** finishUndo(fs, root) for another program in the sandbox. */
export const FINISH = short(finishUndo);
const SOURCE = `process.stdout.write(JSON.stringify((${short(program)})(require('node:fs'), process.argv[1], JSON.parse(process.argv[2]), ${JSON.stringify(UNDO_LIMITS)}, ${FINISH}, (s) => require('node:crypto').createHash('sha256').update(s).digest('hex'))));`;

/** Archil takes a command of 100 KiB at most. A run comes first: one that would no longer fit goes without a point. */
const COMMAND_MAX = 90 * 1024;

/**
 * The command of a run, with the copy made first, in the same go: a second command would cost every answer another round
 * trip. Whatever becomes of the copy, the run starts; it gets the input, and nothing the copy says. Only a restore that was cut
 * off and can't be finished stops it (exit 75), as the bot would work on half of one state and half of another.
 * runId null: no copy, only that.
 */
export function keepingFirst(botPath, runId, command) {
  const going = '"$2/runs/.undo/.going"';
  const program = `timeout -k 1 ${KEEP_S} node -e "$1" "$2" "$3" </dev/null >/dev/null 2>&1`;
  const argv = (source) => ['sh', '-c', `${!source ? '' : runId === null ? `[ ! -e ${going} ] || ${program}; ` : `${program}; `}[ ! -e ${going} ] || { echo 'archie: a restore of its files was cut off and could not be finished' >&2; exit 75; }; shift 3; exec "$@"`,
    'keep', source, botPath, JSON.stringify(runId === null ? { finish: true } : { keep: runId }), ...command];
  const whole = argv(SOURCE);
  return whole.reduce((n, a) => n + Buffer.byteLength(a) + 3, 0) > COMMAND_MAX ? argv('') : whole;
}

const isSeen = (x) => typeof x === 'string' && /^[0-9a-f]{64}$/.test(x);
const isPoint = (id) => typeof id === 'string' && POINT_RE.test(id);
/** What the owner asked for, checked: { list }, { look } or { undo, seen }, seen from that look. null when it is none of them. */
export function undoing({ look, undo, seen } = {}) {
  if (look === undefined && undo === undefined) return { list: true };
  if (look !== undefined && undo !== undefined) return null;
  return isPoint(look) ? { look } : isPoint(undo) && isSeen(seen) ? { undo, seen } : null;
}

export const undoArgv = (botPath, ask) => [RUN_USER.name, 'env', 'node', '-e', SOURCE, botPath, JSON.stringify(ask)];

/** The program's answer. It comes out of the sandbox, so only what has the right shape is passed on. */
export function readUndo({ stdout, exitCode }) {
  let r;
  try { r = exitCode === 0 ? JSON.parse(stdout) : null; } catch { /* said below */ }
  if (r?.changes) {
    const c = r.changes;
    const paths = (a) => (Array.isArray(a) ? a.filter((x) => typeof x === 'string').slice(0, UNDO_LIMITS.paths) : []);
    const part = (key) => { const list = paths(c[key]); return { paths: list, count: Math.max(list.length, Number(c.counts?.[key]) || 0) }; };
    return { changes: { back: part('back'), older: part('older'), away: part('away'), more: c.more === true, memory: c.memory === true, files: c.files === true, seen: isSeen(c.seen) ? c.seen : null } };
  }
  if (!Array.isArray(r?.points)) throw new Error(`looking at a bot's earlier states exited ${exitCode}`);
  return {
    points: r.points.filter((p) => isPoint(p?.id)).map((p) => {
      const [, at, run] = POINT_RE.exec(p.id);
      return { id: p.id, at: new Date(Number(at)), run: run === 'undo' ? null : run, memory: p.memory === true, files: p.files === true };
    }),
    ...(r.gone === true && { gone: true }),
  };
}
