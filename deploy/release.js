// Node opens its debugger on SIGUSR1, and through it any program of the same user could read this process's memory, the admin login
// included. A listener of our own replaces that; it is set before anything else runs.
process.on('SIGUSR1', () => {});
import { createServer } from 'node:http';
// Identifies the running process independently of the provider's service metadata.
// ARCHIE_RELEASE_PREP is only ever set by this file, for the one step that runs as the worker's user (see below).
const prep = process.env.ARCHIE_RELEASE_PREP !== undefined;
const args = prep ? process.env.ARCHIE_RELEASE_PREP.split(' ') : process.argv.slice(2);
// no-discord-key:<launch id>, last, on an app: the operator's image step (archil.js update). This process must have no ARCHIE_DISCORD_KEY.
const keyless = !prep && args[0] === 'start' ? /^no-discord-key:([a-f0-9]{32})$/.exec(args.at(-1))?.[1] : undefined;
if (keyless) args.pop();
// secrets:<sha256 or none>:<write id>, before that one, on an app: the file with the secrets that were changed one at a time (secrets-file.js).
const secretsUse = !prep && args[0] === 'start' ? /^secrets:((?:[a-f0-9]{64}|none):[a-f0-9]{32})$/.exec(args.at(-1))?.[1] : undefined;
if (secretsUse) args.pop();
// people:<restore id>:<owner>:<workspace>:<app>, before those two, on an app: who may use archie is in the database (people-start.js).
const listed = args[0] === 'start' && args.at(-1)?.startsWith('people:') ? args.pop() : undefined;
const [entry, release, attempt, ...others] = args;
// attempt: the operator's id of a first switch to a login per program (switch-logins.js); a start outside one has none.
if (!/^[a-f0-9]{64}$/.test(release ?? '') || !['start', 'keeper'].includes(entry) || others.length
  || (attempt !== undefined && (entry !== 'start' || !/^[a-f0-9]{32}$/.test(attempt)))) throw new Error('Invalid release command');
// Before anything else, the backup and migrations included: the key opens the users' own Discord apps and goes in by a step of its own, so
// a start of the image step that finds it, even empty, does nothing. The operator waits for this line with its launch id.
if (keyless && process.env.ARCHIE_DISCORD_KEY !== undefined) throw await stoppedEarly(`DISCORD_KEY_PRESENT ${keyless}`);
// When there is none, this process says so itself on the service's own address, from here until the programs' launcher takes the port over.
// Only with that answer may a failed update start the image before this one, which would take the key (archil.js fallBack). The day log
// can't say it: what programs print goes there too. Nothing else is answered: a closed connection, as before anything listened.
const early = keyless ? createServer((req, res) => {
  if (req.method !== 'GET' || req.url !== '/healthz') { req.socket.destroy(); return; }
  res.writeHead(503, { 'content-type': 'application/json', connection: 'close', ...sayings() });
  res.end('{"ok":false}');
}).on('error', () => console.error('start: no early answer')).listen(Number(process.env.PORT || 8080), '0.0.0.0').unref() : undefined;
function sayings() {
  return { 'x-archie-release': release, ...(keyless ? { 'x-archie-launch': keyless, 'x-archie-discord-key': 'absent' } : {}) };
}
// The release's own settings (deploy/live-settings.json, in the image), before anything reads the environment. A start with no file, a
// file that is not complete and valid, or a probe stops; only a rehearsal that says ARCHIE_SETTINGS=env keeps its own environment.
if (!prep && entry === 'start') {
  try { (await import('./live-settings.js')).prepareEnv(process.env); } catch (error) {
    throw await stoppedEarly(error?.code === 'LIVE_SETTINGS' ? error.message : 'ERROR');
  }
}
// The changed secrets take the place of the ones in the environment, before anything uses either and while this process can still read the
// file as root. Without exactly the file that the command names, nothing starts: the values before it may be revoked.
let secretsKey;
if (!prep && entry === 'start') {
  const { readSecrets, secretsKeyOf, usedFile } = await import('./secrets-file.js');
  secretsKey = secretsKeyOf(process.env.ARCHIE_VAULT_KEY);
  if (usedFile(secretsUse)) {
    const { dirname } = await import('node:path');
    try { Object.assign(process.env, await readSecrets({ folder: dirname(process.env.ARCHIE_VAULT_FILE ?? ''), fingerprint: usedFile(secretsUse), vaultKey: process.env.ARCHIE_VAULT_KEY })); } catch {
      throw await stoppedEarly('SECRETS_FILE');
    }
  }
}
// Only the command says where the list of people is, never the environment. Checked before the backup and the migrations.
const { checkPeople, peopleDigest, peopleOnStart } = await import('./people-start.js');
let people;
delete process.env.ARCHIE_PEOPLE_LIST;
if (listed !== undefined) {
  try { people = checkPeople(listed, process.env); } catch (error) { throw await stoppedEarly(error.code); }
  process.env.ARCHIE_PEOPLE_LIST = 'database';
}
// A start that stops before its log below is open still says why in the day log, which is all the operator can read. Codes and fixed words only.
// Returns the error to stop with. It has no cause on purpose: Node prints one, and it can name a path.
async function stoppedEarly(why) {
  const line = `start: stopped before serving (${why})`;
  console.error(line);
  const { earlyLine } = await import('./disk-log.js');
  if (!await earlyLine(process.env.ARCHIE_LOG_DIR, line)) console.error('start: that line is not in the day log');
  return new Error(line);
}
// The image starts as root. With separate users the disks get their owners and modes now, and the backup and migrations run
// as the worker's user (they need the data disk and the database, nothing else); the launcher then starts the three
// programs, each as its own user. Without them everything runs as the image's user, as it always did. Never as root.
const { isolated, prepare, drop, dropToImageUser, ownTree, USERS } = await import('./isolate.js');
const separate = isolated(process.env);
// The rule-5 probe (deploy/probe-isolation.js): on a rehearsal only, as root, before anything else. It logs check names and
// PASS or FAIL, then the process ends: zero when every check passed, non-zero otherwise. Nothing else of the service starts.
if (!prep && entry === 'start' && process.env.ARCHIE_PROBE !== undefined) {
  // Exact values only; anything else runs no probe and fails closed below.
  const PROBES = { isolation: './probe-isolation.js', 'slack-coloc': './probe-slack-coloc.js' };
  const probeFile = Object.hasOwn(PROBES, process.env.ARCHIE_PROBE) ? PROBES[process.env.ARCHIE_PROBE] : undefined;
  const runProbe = probeFile ? (await import(probeFile)).runProbe : async () => false;
  const { diskLogs } = await import('./disk-log.js');
  // Every line goes to the console and to the data disk's day log (ARCHIE_LOG_DIR), where the operator's diagnose reads it.
  const save = diskLogs(process.env.ARCHIE_LOG_DIR, (line) => console.error(line));
  const say = (line) => { console.log(line); save?.(`${new Date().toISOString()} ${line}\n`); };
  const passed = await runProbe({ env: process.env, log: say });
  say(passed ? 'probe: ALL PASS' : 'probe: FAILED');
  // The hosting restarts a service that exits, so the probe would run again and again: it stays up and idle instead, until it is
  // stopped. (ARCHIE_PROBE_EXIT=on, for tests only, ends the process with the result as before.)
  if (process.env.ARCHIE_PROBE_EXIT === 'on') process.exit(passed ? 0 : 1);
  say('probe: done, idle until stopped');
  setInterval(() => {}, 2 ** 30);
  await new Promise(() => {});
}
if (!prep && process.getuid?.() === 0) {
  try {
    if (entry === 'start' && separate) await prepare({ env: process.env });
    else if (entry === 'start') await dropToImageUser({ env: process.env });
    else await drop(USERS.node);
  } catch (error) {
    if (entry !== 'start') throw error;
    const why = `preparing the disk or giving up root: ${/^[A-Z][A-Z0-9_]{1,40}$/.test(String(error?.code)) ? error.code : 'ERROR'}`;
    throw await stoppedEarly(why);
  }
}
if (entry === 'start') {
  // From its first line, a start writes to the data disk's day log as well as the console, so a start that stops
  // before the service runs still says why there (archil.js diagnose reads it). Codes and versions only.
  const { diskLogs, printed } = await import('./disk-log.js');
  const save = diskLogs(process.env.ARCHIE_LOG_DIR, (line) => console.error(line));
  const log = (line) => { console.log(line); save?.(`${new Date().toISOString()} ${line}\n`); };
  const said = new WeakSet();
  let start;
  let passHeaders;
  let secretsHeaders;
  let logins;
  let backup; // what this start's backup step took (own-backup.js), once that step says it
  log(`start: release ${release.slice(0, 16)} starting`);
  try {
    const { connect, migrateUp, appliedVersions, listMigrations, startPeople } = await import('@archie/db');
    const { preMigrationBackup, failureCode, recordStartFailure } = await import('./pre-migration-backup.js');
    const { failureDetail } = await import('./hosting-reason.js');
    const { migrateOnStart } = await import('./migrate-on-start.js');
    const { adminLoginReadable, adminNames, checkAdminForm } = await import('./admin-login.js');
    const { checkLogins, loginsOnStart } = await import('./runtime-logins.js');
    // The system keeps showing the environment a process was started with, the admin login included. Linux lets only root read it once a
    // process has given up root. The programs share this user when they have none of their own, so it is tried here, as they could.
    const checkClosed = async () => {
      if (!await adminLoginReadable(process.env.DATABASE_URL)) return true;
      if (process.env.NODE_ENV === 'production') throw Object.assign(new Error('The admin database login is open to the programs'), { code: 'ADMIN_LOGIN_OPEN' });
      return false;
    };
    checkAdminForm(process.env);
    // Before anything is changed: a start that must stop leaves the database, and the logins of the launch before, as they were.
    if (!prep && !separate) await checkClosed();
    const { toolMajor } = await import('./pg-tools.js');
    const { pgTlsFacts } = await import('./pg-tls-facts.js');
    const { dirname } = await import('node:path');
    const dumpMajor = await toolMajor('pg_dump').catch((error) => { log(`start: pg_dump version unknown (${failureCode(error)})`); return null; });
    if (dumpMajor) log(`start: pg_dump version ${dumpMajor}`);
    // Fixed words about the TLS the database tools run in, kept with a backup failure (pg-tls-facts.js): never a name or text.
    const facts = await pgTlsFacts({ databaseUrl: process.env.DATABASE_URL }).catch(() => 'unavailable');
    log(`start: database tools tls: ${facts}`);
    // A backup first, inside Archil, when migrations are pending; if it fails, nothing is migrated (pre-migration-backup.js).
    const vaultPath = process.env.ARCHIE_VAULT_FILE;
    const dataPath = vaultPath && dirname(vaultPath);
    // Why a start stopped goes to failed.json on the data disk (codes only), for the operator's diagnose.
    const stopped = async (step, error, what) => {
      const code = failureCode(error);
      const detail = [failureDetail(error)].find((d) => d && d !== code);
      if (dataPath) await recordStartFailure({ dataPath, release, step, error, facts }).catch(() => log('start: failed.json not written'));
      // No cause on purpose: Node prints an error's cause, which can repeat the connection string.
      const stop = new Error(`${what} (${code}${detail ? `, ${detail}` : ''})${step === 'backup' ? '; nothing was migrated' : ''}`);
      log(`start: ${stop.message}`);
      said.add(stop);
      return stop;
    };
    const steps = async () => {
    try {
      await preMigrationBackup({ databaseUrl: process.env.DATABASE_URL, dataPath, vaultPath, release, connect, appliedVersions, listMigrations, dumpMajor, vaultKey: process.env.ARCHIE_VAULT_KEY, taken: (what) => { backup = what; }, log });
    } catch (error) {
      throw await stopped('backup', error, 'Pre-migration backup failed');
    }
    try {
      await migrateOnStart({ databaseUrl: process.env.DATABASE_URL, address: process.env.ARCHIE_WEB_URL, connect, migrateUp, log });
    } catch (error) {
      throw await stopped('migrate', error, 'Migration on start failed');
    }
    // Then a database login for each program. The admin's stays with this step; no program starts without its own.
    try {
      return await loginsOnStart({ adminUrl: process.env.DATABASE_URL, attempt, log, first: (db) => peopleOnStart(db, people, { startPeople, log }) });
    } catch (error) {
      throw await stopped('logins', error, 'Making the database logins failed');
    }
    };
    // The logins go back to the launcher over the channel it opened for this step, which nothing else holds, and are written nowhere.
    if (prep) {
      const made = await steps();
      await new Promise((resolve, reject) => { process.send({ logins: made, backup }, (error) => (error ? reject(error) : resolve())); });
      await printed();
      process.exit(0);
    }
    if (process.env.ARCHIE_BACKUP_DIR) throw Object.assign(new Error('ARCHIE_BACKUP_DIR does not work with a database login per program'), { code: 'BACKUP_DIR' });
    if (!separate) logins = await steps();
    else {
      const { fork } = await import('node:child_process');
      const { fileURLToPath } = await import('node:url');
      const { once } = await import('node:events');
      const { forApp } = await import('./start.js');
      const { keepStartLines } = await import('./disk-log.js');
      const { checkTaken } = await import('./own-backup.js');
      // The worker's user may not write the day log (the folder is the supervisor's), so this process saves that step's lines.
      const env = { ...forApp('worker', process.env, [], true), ARCHIE_RELEASE_PREP: [entry, release, attempt, listed].filter(Boolean).join(' ') };
      delete env.ARCHIE_LOG_DIR;
      const child = fork(fileURLToPath(new URL('./drop.js', import.meta.url)), ['worker', fileURLToPath(import.meta.url)], { env, stdio: ['ignore', 'pipe', 'inherit', 'ipc'] });
      const lines = keepStartLines(child.stdout, { log, other: (line) => console.log(line) });
      let handed;
      child.on('message', (m) => { if (m?.logins) handed = m; });
      // The channel closes after its last message was read, which can be after the exit.
      const [[code]] = await Promise.all([once(child, 'exit'), once(child, 'disconnect')]);
      await lines;
      if (code !== 0) { const stop = new Error('The backup or migration step failed'); said.add(stop); log('start: the backup or migration step failed'); throw stop; }
      logins = checkLogins(handed?.logins, process.env.DATABASE_URL);
      backup = checkTaken(handed.backup);
    }
    // Again, now that the tools above have run.
    if (!separate) log(`start: the admin database login ${await checkClosed() ? 'cannot' : 'can'} be read from a process of the programs' user`);
    // From here on this process has no admin login to pass on, nor a copy of its password under another name.
    for (const name of adminNames(process.env, process.env.DATABASE_URL)) delete process.env[name];
    // This process wrote today's log as root: what it created goes to the supervisor, who writes it from here on.
    if (separate) await ownTree(process.env.ARCHIE_LOG_DIR, USERS.supervisor.uid, USERS.supervisor.gid).catch(() => {});
    ({ start } = await import('./start.js'));
    ({ passHeaders } = await import('./isolation-pass.js'));
    ({ secretsHeaders } = await import('./secrets-file.js'));
  } catch (error) {
    // Anything else that stops a start before the service runs: a module that will not load, a missing setting.
    if (!said.has(error)) log(`start: stopped before serving (${/^[A-Z][A-Z0-9_]{1,40}$/.test(String(error?.code)) ? error.code : 'ERROR'})`);
    if (prep) await printed(); // why it stopped is what the day log needs most
    throw error;
  }
  if (early?.listening) await new Promise((resolve) => { early.close(resolve); early.closeAllConnections(); });
  const service = start({ logins });
  for (const name of Object.keys(logins)) delete logins[name]; // each program has its own now; nothing here needs them
  service.server.prependListener('request', (req, res) => {
    if (req.url !== '/healthz') return;
    // This process checked the key above, and its answer is its own: no program is asked, and none can write it.
    const nonce = req.headers['x-archie-nonce'];
    const pass = passHeaders(service.isolation(), { settings: process.env.ARCHIE_RELEASE_SETTINGS, nonce, backup });
    for (const [name, value] of Object.entries({ ...pass, ...secretsHeaders({ key: secretsKey, use: secretsUse, nonce }), ...sayings(), ...(listed ? { 'x-archie-people': peopleDigest(listed) } : {}) })) res.setHeader(name, value);
  });
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, service.stop);
  process.exitCode = await service.done;
} else {
  const { startKeeper } = await import('./keeper.js');
  const server = startKeeper({ url: process.env.ARCHIE_HEALTH_URL, port: Number(process.env.PORT || 8080) });
  server.prependListener('request', (req, res) => {
    if (req.url === '/healthz') res.setHeader('x-archie-release', release);
  });
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => {
    server.close();
    server.closeAllConnections();
  });
}
