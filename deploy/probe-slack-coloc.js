// Rule-5 probe for the Slack per-bot programs (receiver, sender, manager) as three separate users, step F. Run as root inside the real service
// image on a rehearsal, with dummy files it makes itself in a folder of its own: it reads no vault, key, database or network, and removes its
// folder. It logs check names and PASS or FAIL. On a rehearsal it runs from release.js with ARCHIE_PROBE=slack-coloc (or by hand, `node deploy/probe-slack-coloc.js`, as root).
import { spawn, spawnSync } from 'node:child_process';
import { rmSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { USERS } from './isolate.js';
import { SLACK_ROLES, fileVar, prepareSlackSecrets, slackChildEnv } from './slack-coloc.js';

const ISOLATE = new URL('./isolate.js', import.meta.url).href;

/** @param {{ env?: NodeJS.ProcessEnv, log: (line: string) => void, getuid?: () => number|undefined, prepare?: typeof prepareSlackSecrets }} o  (the last two are for tests)  @returns {Promise<boolean>} true only when every check passed */
export async function runProbe({ env = process.env, log, getuid = () => process.getuid?.(), prepare = prepareSlackSecrets }) {
  const results = [];
  const check = (name, ok) => { results.push(!!ok); log(`probe: ${ok ? 'PASS' : 'FAIL'} ${name}`); return !!ok; };
  if (getuid() !== 0) { check('started as root', false); return false; }
  if (!env.ARCHIE_VAULT_FILE) { check('the data disk path is set (to keep the files off it)', false); return false; }
  const dataDir = dirname(env.ARCHIE_VAULT_FILE);
  const roles = Object.keys(SLACK_ROLES);
  const work = {}; // the files' paths only: nothing of the real environment is copied, here or into any reader
  const secrets = Object.fromEntries(roles.map((r) => [r, `dummy-${r}-secret`]));
  let parent;
  try {
    ({ parent } = await prepare({ env: work, secrets, dataDir }));
    const st = (p) => { const s = statSync(p); return { uid: s.uid, gid: s.gid, mode: s.mode & 0o7777 }; };
    check('the folder is on another device than the data disk', statSync(parent).dev !== statSync(dataDir).dev);
    check('the folder is root\'s, searchable and not listable', st(parent).uid === 0 && st(parent).mode === 0o711);
    check('each file is its program\'s own, mode 0400', roles.every((r) => st(work[fileVar(r)]).uid === USERS[SLACK_ROLES[r]].uid && st(work[fileVar(r)]).mode === 0o400));

    const J = JSON.stringify;
    const spawnAs = (name, body) => spawnSync(process.execPath, ['--input-type=module', '-e',
      `import { drop, USERS } from '${ISOLATE}'; await drop(USERS['${name}']); const fs = await import('node:fs'); if (Object.keys(process.env).some((k) => k !== 'PATH' && k !== 'PROBE_DUMMY')) process.exit(15); const refused = (e) => process.exit(e?.code === 'EACCES' || e?.code === 'EPERM' ? 13 : 14); ${body}`], { timeout: 10_000, encoding: 'utf8', env: { PATH: process.env.PATH, PROBE_DUMMY: 'dummy' } }); // an environment of dummy names only: a reader that sees any other name is 'broken', so a check cannot pass on it
    const outcome = (r) => (r.error || r.signal || r.status === null ? 'broken' : r.status === 0 ? 'ok' : r.status === 13 ? 'denied' : 'broken');
    const doit = (name, act) => outcome(spawnAs(name, `try { ${act}; process.exit(0); } catch (e) { refused(e); }`));
    const yes = (o) => o === 'ok';
    const no = (o) => o === 'denied';
    const read = (name, file) => doit(name, `fs.readFileSync(${J(file)})`);

    for (const r of roles) {
      const me = SLACK_ROLES[r];
      check(`${r} reads its own file, and it holds its own dummy value`, yes(doit(me, `if (fs.readFileSync(${J(work[fileVar(r)])}, 'utf8') !== ${J(secrets[r])}) throw new Error('not its own')`)));
      check(`${r} cannot read any other program's file`, roles.filter((o) => o !== r).every((o) => no(read(me, work[fileVar(o)]))));
      check(`${r} cannot list, add to, rename or remove in the folder`, [`fs.readdirSync(${J(parent)})`, `fs.writeFileSync(${J(parent + '/x')}, 'x')`, `fs.renameSync(${J(work[fileVar(r)])}, ${J(parent + '/moved')})`, `fs.unlinkSync(${J(work[fileVar(r)])})`].every((act) => no(doit(me, act))));
    }
    for (const who of ['supervisor', 'node', 'gateway', 'web', 'worker']) {
      check(`${who} cannot read any Slack program's file`, roles.every((r) => no(read(who, work[fileVar(r)]))));
    }

    // Environment: what each program is started with holds its own file path and nothing of the others'. The supervisor's own environment
    // carries every path (as the launcher builds them), so this checks the allowlist, not the launcher's.
    const sentinel = { ...work, ARCHIE_VAULT_KEY: 'dummy-vault', SLACK_SIGNING_SECRET: 'dummy-signing', ...Object.fromEntries(roles.map((r) => [`ARCHIE_SLACK_${r.toUpperCase()}_DATABASE_URL`, `dummy-db-${r}`])) };
    check('a program\'s environment has only its own file path and database login', roles.every((r) => {
      const e = slackChildEnv(r, sentinel);
      const mine = new Set([fileVar(r), `ARCHIE_SLACK_${r.toUpperCase()}_DATABASE_URL`]);
      return e[fileVar(r)] === work[fileVar(r)] && !Object.keys(e).some((k) => /^(ARCHIE_SLACK_|SLACK_|ARCHIE_VAULT)/.test(k) && !mine.has(k));
    }));

    // The environment of another program's process cannot be read: one idle process per role, one reader per other role.
    const idle = (name) => spawn(process.execPath, ['-e', "console.log('ready'); setTimeout(() => {}, 60000);"], { uid: USERS[name].uid, gid: USERS[name].gid, env: { PROBE_MARK: 'dummy-marker' }, stdio: ['ignore', 'pipe', 'ignore'] });
    for (const r of roles) {
      const target = idle(SLACK_ROLES[r]);
      try {
        const up = await new Promise((resolve) => { const t = setTimeout(() => resolve(false), 10_000); target.stdout.once('data', () => { clearTimeout(t); resolve(true); }); target.once('error', () => resolve(false)); });
        check(`an idle ${r} process started`, up && !!target.pid);
        if (up && target.pid) {
          const environ = `/proc/${target.pid}/environ`;
          check(`control: ${r} reads its own program's environment`, yes(read(SLACK_ROLES[r], environ)));
          check(`no other program reads the ${r} program's environment`, [...roles.filter((o) => o !== r).map((o) => SLACK_ROLES[o]), 'gateway', 'web', 'worker', 'supervisor'].every((who) => no(read(who, environ))));
        }
      } finally { target.kill('SIGKILL'); }
    }
    log('probe: scope: users, file modes and owners, the folder\'s device, and process environments only. Not proven here: the launcher\'s real start path, the database logins and their grants, descriptors or messages between programs.');
    check('a dropped program cannot get root or any capability back', roles.every((r) => spawnAs(SLACK_ROLES[r], `let back = false; try { process.setuid(0); back = true; } catch {} process.exit(back ? 1 : 0);`).status === 0));
  } catch (e) {
    // an incomplete cleanup names the folder to remove: a generic failure would leave the operator to hunt for it
    if (e?.leftover) log(`probe: FAIL setup failed and cleanup is incomplete: remove ${e.leftover} by hand`);
    else check('the probe ran without an error', false);
    results.push(false);
  } finally {
    if (parent) {
      try { rmSync(parent, { recursive: true, force: true }); } catch { check(`its folder was removed (remove ${parent} by hand)`, false); }
    }
  }
  return results.length > 0 && results.every(Boolean);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const passed = await runProbe({ log: (line) => console.log(line) });
  console.log(passed ? 'probe: ALL PASS' : 'probe: FAILED');
  process.exit(passed ? 0 : 1);
}
