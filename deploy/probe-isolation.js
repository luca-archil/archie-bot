// Rule-5 probe for separate system users, run inside the real service image on a rehearsal: ARCHIE_PROBE=isolation (release.js).
// Needs root. Works only in a folder of its own on the data disk, with dummy files it makes; it reads no vault, key, backup, log,
// database or network. It logs check names and PASS or FAIL, plus the group numbers when a group check fails, and removes its folder.
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { GATEWAY_PUB, GROUPS, USERS, prepare } from './isolate.js';

const ISOLATE = new URL('./isolate.js', import.meta.url).href;
const DROP = new URL('./drop.js', import.meta.url).pathname;

/**
 * The kernel's supplementary groups from the text of /proc/self/status, without the main group (it may or may not be listed), sorted.
 * The list is empty for a program with no extra groups, so only this one line is read. No such line: null, which no check accepts.
 * @param {string} status  @param {number} gid
 */
export function extraGroups(status, gid) {
  const line = /^Groups:[ \t]*([0-9 \t]*)$/m.exec(status)?.[1];
  return line === undefined ? null : line.split(/[ \t]+/).filter(Boolean).map(Number).filter((n) => n !== gid).sort((x, y) => x - y);
}

/** @param {{ env: NodeJS.ProcessEnv, log: (line: string) => void }} o  @returns {Promise<boolean>} true only when every check passed */
export async function runProbe({ env, log }) {
  const results = [];
  const check = (name, ok) => { results.push(!!ok); log(`probe: ${ok ? 'PASS' : 'FAIL'} ${name}`); return !!ok; };
  if (process.getuid?.() !== 0) { check('started as root', false); return false; }
  if (!env.ARCHIE_VAULT_FILE) { check('the data disk paths are set', false); return false; }
  const dir = join(dirname(env.ARCHIE_VAULT_FILE), `archie-probe-${randomBytes(4).toString('hex')}`);
  const vault = join(dir, 'vault.json');
  const discord = join(dir, 'discord-keys.json');
  const backups = join(dir, 'backups');
  let pubParent; // the gateway's folder is made by prepare() on local disk, never on the data disk
  let pub;
  try {
    mkdirSync(backups, { recursive: true });
    writeFileSync(vault, 'dummy-connector');
    writeFileSync(discord, 'dummy-discord');
    writeFileSync(join(backups, 'old.sql'), 'dummy');
    writeFileSync(join(backups, 'old.log'), 'dummy');
    chmodSync(dir, 0o755);
    const prepared = { ARCHIE_VAULT_FILE: vault }; // as live: no ARCHIE_DISCORD_FILE
    await prepare({ env: prepared, getuid: () => 0 });
    pubParent = prepared.ARCHIE_GATEWAY_DIR;
    pub = join(pubParent, GATEWAY_PUB);
    check('prepare made the gateway folder and a key of its own', !!pubParent && pubParent.startsWith(tmpdir()) && Buffer.from(prepared.ARCHIE_GATEWAY_KEY ?? '', 'base64').length === 32);
    const st = (p) => { const s = statSync(p); return { uid: s.uid, gid: s.gid, mode: s.mode & 0o7777 }; };
    check('the Discord vault is found beside the vault when its name is not set', prepared.ARCHIE_DISCORD_FILE === discord);
    check('the data disk keeps owners', st(vault).uid === USERS.web.uid && st(discord).gid === GROUPS.app && st(vault).gid === GROUPS.app);
    check('the data disk keeps modes', st(vault).mode === 0o640 && st(dir).mode === 0o771);
    check('earlier backups and logs belong to the worker after the hand-over', st(join(backups, 'old.sql')).uid === USERS.worker.uid && st(join(backups, 'old.log')).uid === USERS.worker.uid);

    // One child per user, started the real way: root, then drop() as that user, then one action. A refusal only counts as one when the
    // child saw EACCES or EPERM from the action itself: a child that could not start, did not drop, was killed or timed out is 'broken'.
    const J = JSON.stringify;
    const spawnAs = (name, body) => spawnSync(process.execPath, ['--input-type=module', '-e',
      `import { drop, USERS } from '${ISOLATE}'; await drop(USERS['${name}']); const fs = await import('node:fs'); const refused = (e) => process.exit(e?.code === 'EACCES' || e?.code === 'EPERM' ? 13 : 1); ${body}`], { timeout: 20_000, encoding: 'utf8' });
    const outcome = (r) => (r.error || r.signal || r.status === null ? 'broken' : r.status === 0 ? 'ok' : r.status === 13 ? 'denied' : 'broken');
    const as = (name, code) => spawnAs(name, code).status;
    const doit = (name, act) => outcome(spawnAs(name, `try { ${act}; process.exit(0); } catch (e) { refused(e); }`));
    const yes = (o) => o === 'ok';
    const no = (o) => o === 'denied';
    const read = (name, file) => doit(name, `fs.readFileSync(${J(file)})`);
    const write = (name, file) => doit(name, `fs.writeFileSync(${J(file)}, 'x')`);
    const list = (name, folder) => doit(name, `fs.readdirSync(${J(folder)})`);
    // Writing into a vault file in place, checked on the files as prepare() left them: a later replacement belongs to whoever made it,
    // and web and worker may both replace either file (account deletion removes entries from both).
    check('gateway does not write the Discord vault file', no(write('gateway', discord)));
    check('worker does not write the connector vault file', no(write('worker', vault)));
    check('worker does not write the Discord vault file', no(write('worker', discord)));
    // The layout relies on user and main group only (the data disk ignores extra groups): web and worker share a main group, the gateway has its own.
    check('gateway does not read the Discord vault', no(read('gateway', discord)));
    check('gateway does not read the connector vault', no(read('gateway', vault)));
    check('web reads both vaults', yes(read('web', discord)) && yes(read('web', vault)));
    check('worker reads both vaults', yes(read('worker', discord)) && yes(read('worker', vault)));
    check('gateway does not write the data directory', no(write('gateway', join(dir, 'g'))));
    check('worker writes the data directory', yes(write('worker', join(dir, 'w'))));
    check('web writes the data directory', yes(write('web', join(dir, 'x'))));
    // What the vault code does: a new file in the folder, given to the program's own main group, renamed over the old one.
    const swap = (name, file) => doit(name, `const t = ${J(file + '.pending-write')}; fs.writeFileSync(t, 'x', { mode: 0o640 }); fs.chownSync(t, process.getuid(), process.getgid()); fs.chmodSync(t, 0o640); fs.renameSync(t, ${J(file)})`);
    check('web replaces a vault file by rename and the other program still reads it', yes(swap('web', discord)) && yes(read('worker', discord)) && yes(read('web', discord)));
    check('worker replaces a vault file by rename and web still reads it', yes(swap('worker', vault)) && yes(read('web', vault)) && yes(read('worker', vault)));
    check('web replaces the vault file the worker replaced and the worker still reads it', yes(swap('web', vault)) && yes(read('worker', vault)) && yes(read('web', vault)));
    check('the gateway still cannot read a vault file after it was replaced', no(read('gateway', discord)) && no(read('gateway', vault)));

    // The gateway's folder (projection.js): web's, with the gateway's main group, mode 0710, under a parent that is root's, made by prepare() itself.
    const known = join(pub, 'current');
    const publish = (name) => doit(name, `const t = ${J(join(pub, '.next'))}; fs.rmSync(t, { force: true }); fs.writeFileSync(t, 'dummy-' + process.getuid(), { mode: 0o644 }); fs.chmodSync(t, 0o644); fs.renameSync(t, ${J(known)})`);
    const text = (name, file) => spawnAs(name, `try { process.stdout.write(fs.readFileSync(${J(file)}, 'utf8')); } catch { process.exit(1); }`);
    check('the gateway folder is web\'s, in the gateway\'s group, closed to others, and its parent is root\'s', st(pub).uid === USERS.web.uid && st(pub).gid === USERS.gateway.gid && st(pub).mode === 0o710 && st(pubParent).uid === 0 && st(pubParent).mode === 0o755);
    check('web publishes a file there by staging and rename', yes(publish('web')));
    check('the gateway reads it by its known name', text('gateway', known).stdout === `dummy-${USERS.web.uid}`);
    check('the gateway cannot list the folder', no(list('gateway', pub)));
    check('the gateway cannot write, replace or stage anything there', no(write('gateway', known)) && no(write('gateway', join(pub, 'g'))) && no(publish('gateway')));
    check('the worker cannot read the file, list the folder or write there', no(read('worker', known)) && no(list('worker', pub)) && no(write('worker', join(pub, 'w'))) && no(publish('worker')));
    check('the supervisor and the image user cannot read the published file', no(read('supervisor', known)) && no(read('node', known)));
    // Beside the folder, in its parent: each of the three moves is tried on its own and must be refused by the permissions.
    const meddle = (name) => [`fs.renameSync(${J(pub)}, ${J(pub + '-x')})`, `fs.rmdirSync(${J(pub)})`, `fs.mkdirSync(${J(join(pubParent, 'extra'))})`].map((act) => doit(name, act));
    check('neither the worker nor web nor the gateway can move, remove or add beside the folder in its parent', ['worker', 'web', 'gateway'].every((who) => meddle(who).every(no)));
    check('after all that web can still publish and the gateway still reads the new copy', yes(publish('web')) && text('gateway', known).stdout === `dummy-${USERS.web.uid}`);
    check('a dropped program cannot get root or any capability back', as('gateway', `let back = false; try { process.setuid(0); back = true; } catch {} const s = fs.readFileSync('/proc/self/status', 'utf8'); process.exit(back || /^Cap(Eff|Prm|Inh):\\s*[0-9a-f]*[1-9a-f]/m.test(s) ? 1 : 0);`) === 0);

    // The supplementary groups after the drop are exactly the listed ones, no others from root.
    for (const name of ['gateway', 'web', 'worker']) {
      const want = [...USERS[name].groups].sort((x, y) => x - y).join(',');
      const r = spawnAs(name, `process.stdout.write(fs.readFileSync('/proc/self/status', 'utf8'));`);
      const have = r.status === 0 ? extraGroups(r.stdout, USERS[name].gid)?.join(',') : undefined;
      if (!check(`${name} has exactly its listed groups`, have === want)) log(`probe: ${name} extra groups found [${have ?? 'unreadable'}], listed [${want}]`);
    }

    // The point of it all: the gateway cannot read another program's environment. An idle process owned by the worker, with a dummy marker in
    // its environment (started with the user set before it runs, as an ordinary process of that user). A worker-dropped reader is the control, so a FAIL means something.
    const target = spawn(process.execPath, ['-e', "console.log('ready'); setTimeout(() => {}, 60000);"], { uid: USERS.worker.uid, gid: USERS.worker.gid, env: { PROBE_MARK: 'dummy-marker' }, stdio: ['ignore', 'pipe', 'ignore'] });
    try {
      const up = await new Promise((resolve) => { const t = setTimeout(() => resolve(false), 10_000); target.stdout.once('data', () => { clearTimeout(t); resolve(true); }); target.once('error', () => resolve(false)); });
      check('an idle worker process for the environment check started', up && !!target.pid);
      if (up && target.pid) {
        const environ = `/proc/${target.pid}/environ`;
        check('control: a worker process can read its own program\'s environment', yes(read('worker', environ)));
        check('the gateway cannot read the worker\'s environment', no(read('gateway', environ)));
        check('the web program cannot read the worker\'s environment', no(read('web', environ)));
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
    if (pubParent) rmSync(pubParent, { recursive: true, force: true });
  }
  return results.length > 0 && results.every(Boolean);
}
