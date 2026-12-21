// Rule-5 probe for separate system users, run inside the real service image on a rehearsal: ARCHIE_PROBE=isolation (release.js).
// Needs root. Works only in a folder of its own on the data disk, with dummy files it makes; it reads no vault, key, backup, log,
// database or network. It logs check names and PASS or FAIL, nothing else, and removes its folder.
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { GATEWAY_PUB, GROUPS, USERS, prepare } from './isolate.js';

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
  const pubParent = join(tmpdir(), `archie-probe-pub-${randomBytes(4).toString('hex')}`); // the gateway's folder is never on the data disk
  const pub = join(pubParent, GATEWAY_PUB);
  try {
    mkdirSync(backups, { recursive: true });
    writeFileSync(vault, 'dummy-connector');
    writeFileSync(discord, 'dummy-discord');
    writeFileSync(join(backups, 'old.sql'), 'dummy');
    writeFileSync(join(backups, 'old.log'), 'dummy');
    chmodSync(dir, 0o755);
    await prepare({ env: { ARCHIE_VAULT_FILE: vault, ARCHIE_DISCORD_FILE: discord, ARCHIE_GATEWAY_DIR: pubParent }, getuid: () => 0 });
    const st = (p) => { const s = statSync(p); return { uid: s.uid, gid: s.gid, mode: s.mode & 0o7777 }; };
    check('the data disk keeps owners', st(vault).uid === USERS.web.uid && st(discord).gid === GROUPS.app && st(vault).gid === GROUPS.app);
    check('the data disk keeps modes', st(vault).mode === 0o640 && st(dir).mode === 0o771);
    check('earlier backups and logs belong to the worker after the hand-over', st(join(backups, 'old.sql')).uid === USERS.worker.uid && st(join(backups, 'old.log')).uid === USERS.worker.uid);

    // One child per user, started the real way: root, then drop() as that user, then one action. Nothing but its exit code is read.
    const as = (name, code) => spawnSync(process.execPath, ['--input-type=module', '-e',
      `import { drop, USERS } from '${ISOLATE}'; await drop(USERS['${name}']); const fs = await import('node:fs'); ${code}`], { timeout: 20_000 }).status;
    const read = (name, file) => as(name, `try { fs.readFileSync(${JSON.stringify(file)}); process.exit(0); } catch { process.exit(1); }`) === 0;
    const write = (name, file) => as(name, `try { fs.writeFileSync(${JSON.stringify(file)}, 'x'); process.exit(0); } catch { process.exit(1); }`) === 0;
    // The layout relies on user and main group only (the data disk ignores extra groups): web and worker share a main group, the gateway has its own.
    check('gateway does not read the Discord vault', !read('gateway', discord));
    check('gateway does not read the connector vault', !read('gateway', vault));
    check('web reads both vaults', read('web', discord) && read('web', vault));
    check('worker reads both vaults', read('worker', discord) && read('worker', vault));
    check('gateway does not write the data directory', !write('gateway', join(dir, 'g')));
    check('worker writes the data directory', write('worker', join(dir, 'w')));
    check('web writes the data directory', write('web', join(dir, 'x')));
    // What the vault code does: a new file in the folder, given to the program's own main group, renamed over the old one.
    const swap = (name, file) => as(name, `try { const t = ${JSON.stringify(file + '.pending-write')}; fs.writeFileSync(t, 'x', { mode: 0o640 }); fs.chownSync(t, process.getuid(), process.getgid()); fs.chmodSync(t, 0o640); fs.renameSync(t, ${JSON.stringify(file)}); process.exit(0); } catch { process.exit(1); }`) === 0;
    check('web replaces a vault file by rename and the other program still reads it', swap('web', discord) && read('worker', discord) && read('web', discord));
    check('worker replaces a vault file by rename and web still reads it', swap('worker', vault) && read('web', vault) && read('worker', vault));
    check('the gateway still cannot read a vault file after it was replaced', !read('gateway', discord) && !read('gateway', vault));

    // The gateway's folder (projection.js): web's, with the gateway's main group, mode 0710, under a parent that is root's. All as the real users.
    const known = join(pub, 'current');
    const publish = (name) => as(name, `try { const t = ${JSON.stringify(join(pub, '.next'))}; fs.rmSync(t, { force: true }); fs.writeFileSync(t, 'dummy-' + process.getuid(), { mode: 0o644 }); fs.chmodSync(t, 0o644); fs.renameSync(t, ${JSON.stringify(known)}); process.exit(0); } catch { process.exit(1); }`) === 0;
    const list = (name, folder) => as(name, `try { fs.readdirSync(${JSON.stringify(folder)}); process.exit(0); } catch { process.exit(1); }`) === 0;
    const text = (name, file) => spawnSync(process.execPath, ['--input-type=module', '-e', `import { drop, USERS } from '${ISOLATE}'; await drop(USERS['${name}']); const fs = await import('node:fs'); try { process.stdout.write(fs.readFileSync(${JSON.stringify(file)}, 'utf8')); } catch { process.exit(1); }`], { timeout: 20_000, encoding: 'utf8' });
    check('the gateway folder is web\'s, in the gateway\'s group, closed to others, and its parent is root\'s', st(pub).uid === USERS.web.uid && st(pub).gid === USERS.gateway.gid && st(pub).mode === 0o710 && st(pubParent).uid === 0 && st(pubParent).mode === 0o755);
    check('web publishes a file there by staging and rename', publish('web'));
    check('the gateway reads it by its known name', text('gateway', known).stdout === `dummy-${USERS.web.uid}`);
    check('the gateway cannot list the folder', !list('gateway', pub));
    check('the gateway cannot write, replace or stage anything there', !write('gateway', known) && !write('gateway', join(pub, 'g')) && !publish('gateway'));
    check('the worker cannot read the file, list the folder or write there', !read('worker', known) && !list('worker', pub) && !write('worker', join(pub, 'w')) && !publish('worker'));
    check('the supervisor and the image user cannot read the published file', !read('supervisor', known) && !read('node', known));
    const meddle = (name) => as(name, `try { fs.renameSync(${JSON.stringify(pub)}, ${JSON.stringify(pub + '-x')}); process.exit(0); } catch {} try { fs.rmSync(${JSON.stringify(pub)}, { recursive: true }); process.exit(0); } catch {} try { fs.mkdirSync(${JSON.stringify(join(pubParent, 'extra'))}); process.exit(0); } catch {} process.exit(1);`) === 0;
    check('neither the worker nor web nor the gateway can move, remove or add beside the folder in its parent', !meddle('worker') && !meddle('web') && !meddle('gateway'));
    check('after all that web can still publish and the gateway still reads the new copy', publish('web') && text('gateway', known).stdout === `dummy-${USERS.web.uid}`);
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
    rmSync(pubParent, { recursive: true, force: true });
  }
  return results.length > 0 && results.every(Boolean);
}
