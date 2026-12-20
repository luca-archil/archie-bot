// Rule-5 probe for separate system users, run inside the real service image on a rehearsal: ARCHIE_PROBE=isolation (release.js).
// Needs root. Works only in a folder of its own on the data disk, with dummy files it makes; it reads no vault, key, backup, log,
// database or network. It logs check names and PASS or FAIL, nothing else, and removes its folder.
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, chownSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { GROUPS, USERS, prepare } from './isolate.js';

const ISOLATE = new URL('./isolate.js', import.meta.url).href;
const DROP = new URL('./drop.js', import.meta.url).pathname;

/** @param {{ env: NodeJS.ProcessEnv, log: (line: string) => void }} o  @returns {Promise<boolean>} true only when every check passed */
export async function runProbe({ env, log }) {
  const results = [];
  const check = (name, ok) => { results.push(!!ok); log(`probe: ${ok ? 'PASS' : 'FAIL'} ${name}`); return !!ok; };
  if (process.getuid?.() !== 0) { check('started as root', false); return false; }
  if (!env.ARCHIE_VAULT_FILE || !env.ARCHIE_DISCORD_FILE) { check('the data disk paths are set', false); return false; }
  const dir = join(dirname(env.ARCHIE_VAULT_FILE), `archie-probe-${randomBytes(4).toString('hex')}`);
  const vault = join(dir, 'vault.json');
  const discord = join(dir, 'discord-keys.json');
  const backups = join(dir, 'backups');
  try {
    mkdirSync(backups, { recursive: true });
    writeFileSync(vault, 'dummy-connector');
    writeFileSync(discord, 'dummy-discord');
    writeFileSync(join(backups, 'old.sql'), 'dummy');
    writeFileSync(join(backups, 'old.log'), 'dummy');
    chmodSync(dir, 0o755);
    const groupChecks = [];
    await prepare({ env: { ARCHIE_VAULT_FILE: vault, ARCHIE_DISCORD_FILE: discord }, getuid: () => 0 });
    const st = (p) => { const s = statSync(p); return { uid: s.uid, gid: s.gid, mode: s.mode & 0o7777 }; };
    check('the data disk keeps owners', st(vault).uid === USERS.web.uid && st(discord).gid === GROUPS.discord);
    check('the data disk keeps modes', st(vault).mode === 0o640 && st(dir).mode === 0o771);
    check('earlier backups and logs belong to the worker after the hand-over', st(join(backups, 'old.sql')).uid === USERS.worker.uid && st(join(backups, 'old.log')).uid === USERS.worker.uid);

    // One child per user, started the real way: root, then drop() as that user, then one action. Nothing but its exit code is read.
    const as = (name, code) => spawnSync(process.execPath, ['--input-type=module', '-e',
      `import { drop, USERS } from '${ISOLATE}'; await drop(USERS['${name}']); const fs = await import('node:fs'); ${code}`], { timeout: 20_000 }).status;
    const read = (name, file) => as(name, `try { fs.readFileSync(${JSON.stringify(file)}); process.exit(0); } catch { process.exit(1); }`) === 0;
    const write = (name, file) => as(name, `try { fs.writeFileSync(${JSON.stringify(file)}, 'x'); process.exit(0); } catch { process.exit(1); }`) === 0;
    groupChecks.push(check('gateway reads the Discord vault', read('gateway', discord)));
    groupChecks.push(check('gateway does not read the connector vault', !read('gateway', vault)));
    groupChecks.push(check('web reads both vaults', read('web', discord) && read('web', vault)));
    groupChecks.push(check('worker reads both vaults', read('worker', discord) && read('worker', vault)));
    groupChecks.push(check('gateway does not write the data directory', !write('gateway', join(dir, 'g'))));
    groupChecks.push(check('worker writes the data directory', write('worker', join(dir, 'w'))));
    // When a group-based check failed, say why, and repeat the same three on the local disk as a control. Notes are not checks: they only
    // explain a FAIL (the error code the dropped program saw, and whether the same set-up works where groups are always honoured).
    if (!groupChecks.every(Boolean)) {
      const why = (name, op, file) => {
        const code = op === 'read' ? `fs.readFileSync(${JSON.stringify(file)})` : `fs.writeFileSync(${JSON.stringify(file)}, 'x')`;
        const r = spawnSync(process.execPath, ['--input-type=module', '-e',
          `import { drop, USERS } from '${ISOLATE}'; await drop(USERS['${name}']); const fs = await import('node:fs'); try { ${code}; console.log('ok'); } catch (e) { console.log(e.code ?? 'error'); }`], { timeout: 20_000, encoding: 'utf8' });
        return String(r.stdout ?? '').trim() || 'none';
      };
      const note = (label, base) => {
        log(`probe: note ${label}: gateway reads Discord vault -> ${why('gateway', 'read', join(base, 'discord-keys.json'))}; worker reads Discord vault -> ${why('worker', 'read', join(base, 'discord-keys.json'))}; worker reads connector vault -> ${why('worker', 'read', join(base, 'vault.json'))}; worker writes directory -> ${why('worker', 'write', join(base, 'w2'))}`);
      };
      note('data disk', dir);
      // The layout that does not need extra groups: a file or folder whose group is the program's own main group.
      const prim = (base) => {
        const f = join(base, 'main-gid.txt'); const d = join(base, 'main-gid-dir');
        writeFileSync(f, 'dummy'); chmodSync(f, 0o640); chownSync(f, 0, USERS.gateway.gid);
        mkdirSync(d); chmodSync(d, 0o770); chownSync(d, 0, USERS.worker.gid);
        log(`probe: note main-group access in ${base === dir ? 'data disk' : 'local disk'}: gateway reads a file of its main group -> ${why('gateway', 'read', f)}; worker writes a folder of its main group -> ${why('worker', 'write', join(d, 'x'))}; owner (web) reads its own 0600 file -> ${(() => { const o = join(base, 'own.txt'); writeFileSync(o, 'dummy'); chmodSync(o, 0o600); chownSync(o, USERS.web.uid, USERS.web.gid); return why('web', 'read', o); })()}`);
      };
      prim(dir);
      const local = join(tmpdir(), `archie-probe-ctl-${randomBytes(4).toString('hex')}`);
      try {
        mkdirSync(local, { recursive: true });
        writeFileSync(join(local, 'vault.json'), 'dummy-connector');
        writeFileSync(join(local, 'discord-keys.json'), 'dummy-discord');
        chmodSync(local, 0o755);
        await prepare({ env: { ARCHIE_VAULT_FILE: join(local, 'vault.json'), ARCHIE_DISCORD_FILE: join(local, 'discord-keys.json') }, getuid: () => 0 });
        note('control, local disk', local);
        prim(local);
      } catch { log('probe: note control, local disk: could not be set up'); } finally { rmSync(local, { recursive: true, force: true }); }
    }
    check('a dropped program cannot get root or any capability back', as('gateway', `let back = false; try { process.setuid(0); back = true; } catch {} const s = fs.readFileSync('/proc/self/status', 'utf8'); process.exit(back || /^Cap(Eff|Prm|Inh):\\s*[0-9a-f]*[1-9a-f]/m.test(s) ? 1 : 0);`) === 0);

    check('gateway does not write the Discord vault file', !write('gateway', discord));
    check('worker does not write the connector vault file', !write('worker', vault));
    check('worker does not write the Discord vault file', !write('worker', discord));
    // The supplementary groups after the drop are exactly the listed ones, no others from root.
    for (const name of ['gateway', 'web', 'worker']) {
      const want = [...USERS[name].groups].sort((x, y) => x - y).join(',');
      check(`${name} has exactly its listed groups`, as(name, `const g = /^Groups:\\s*(.*)$/m.exec(fs.readFileSync('/proc/self/status', 'utf8'))?.[1] ?? ''; const have = g.split(/\\s+/).filter(Boolean).map(Number).filter((n) => n !== ${USERS[name].gid}).sort((x, y) => x - y).join(','); process.exit(have === ${JSON.stringify(want)} || (${JSON.stringify(want)} === '' && have === '') ? 0 : 1);`) === 0);
    }

    // The point of it all: the gateway cannot read another program's environment. An idle process owned by the worker, with a dummy marker in
    // its environment (started with the user set before it runs, as an ordinary process of that user). A worker-dropped reader is the control, so a FAIL means something.
    const target = spawn(process.execPath, ['-e', "console.log('ready'); setTimeout(() => {}, 60000);"], { uid: USERS.worker.uid, gid: USERS.worker.gid, env: { PROBE_MARK: 'dummy-marker' }, stdio: ['ignore', 'pipe', 'ignore'] });
    try {
      const up = await new Promise((resolve) => { const t = setTimeout(() => resolve(false), 10_000); target.stdout.once('data', () => { clearTimeout(t); resolve(true); }); target.once('error', () => resolve(false)); });
      check('an idle worker process for the environment check started', up && !!target.pid);
      if (up && target.pid) {
        const environ = `/proc/${target.pid}/environ`;
        check('control: a worker process can read its own program\'s environment', read('worker', environ));
        check('the gateway cannot read the worker\'s environment', !read('gateway', environ));
        check('the web program cannot read the worker\'s environment', !read('web', environ));
      }
    } finally { target.kill('SIGKILL'); }

    // Bounded shutdown: drop.js's program ends within 5 seconds of its launcher's channel closing.
    const idle = join(dir, 'idle.mjs');
    writeFileSync(idle, 'setTimeout(() => {}, 60000);');
    chmodSync(idle, 0o644);
    const t0 = Date.now();
    const bounded = spawnSync(process.execPath, ['-e', `const { fork } = require('node:child_process');
      const c = fork(${JSON.stringify(DROP)}, ['web', ${JSON.stringify(idle)}], { stdio: 'ignore' });
      c.on('exit', () => process.exit(0)); setTimeout(() => c.disconnect(), 1000); setTimeout(() => { c.kill('SIGKILL'); process.exit(3); }, 6000);`], { timeout: 9000 });
    check('closing the launcher channel ends a dropped program within 5 seconds', bounded.status === 0 && Date.now() - t0 < 6500);
  } catch {
    check('the probe ran without an error', false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  return results.length > 0 && results.every(Boolean);
}
